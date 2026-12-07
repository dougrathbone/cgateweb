'use strict';

const { NetworkSyncCoordinator } = require('../src/networkSyncCoordinator');

describe('NetworkSyncCoordinator', () => {
    let logger;
    let warn;
    let haDiscovery;
    let initService;
    let security;
    let resync;
    let settings;

    const build = () => new NetworkSyncCoordinator({
        getSettings: () => settings,
        logger,
        warn,
        getHaDiscovery: () => haDiscovery,
        getInitializationService: () => initService,
        getSecurityEventHandler: () => security,
        getStateResyncCoordinator: () => resync
    });

    beforeEach(() => {
        jest.useFakeTimers();
        jest.setSystemTime(new Date('2026-12-07T00:00:00Z'));
        logger = { info: jest.fn(), debug: jest.fn() };
        warn = jest.fn();
        haDiscovery = { handleNetworkSyncComplete: jest.fn() };
        initService = { resumeStoppedPolls: jest.fn() };
        security = { requestStatusSync: jest.fn() };
        resync = { requestResync: jest.fn() };
        settings = { networkSyncCoalesceMs: 1000, networkSyncMinIntervalMs: 60000 };
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    const refreshCount = () => haDiscovery.handleNetworkSyncComplete.mock.calls.length;

    it('runs every post-sync effect once for the first sync of a network', () => {
        const coordinator = build();

        coordinator.handleSyncComplete('254');

        expect(haDiscovery.handleNetworkSyncComplete).toHaveBeenCalledWith('254');
        expect(initService.resumeStoppedPolls).toHaveBeenCalledWith('254');
        expect(security.requestStatusSync).toHaveBeenCalledWith('254', 'sync');
        expect(resync.requestResync).toHaveBeenCalledWith('network-sync');
    });

    it('collapses copies of one sync that arrive within the coalesce window', () => {
        const coordinator = build();

        coordinator.handleSyncComplete('254');
        jest.advanceTimersByTime(200);
        coordinator.handleSyncComplete('254');
        coordinator.handleSyncComplete('254');

        expect(refreshCount()).toBe(1);
    });

    it('defers a refresh that arrives too soon after the last one and runs it at the boundary', () => {
        const coordinator = build();
        coordinator.handleSyncComplete('254');
        jest.advanceTimersByTime(5000);

        coordinator.handleSyncComplete('254');

        expect(refreshCount()).toBe(1);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('deferring the next refresh'));

        jest.advanceTimersByTime(60000);

        expect(refreshCount()).toBe(2);
    });

    it('folds further syncs into a pending deferred refresh instead of stacking runs', () => {
        const coordinator = build();
        coordinator.handleSyncComplete('254');
        jest.advanceTimersByTime(5000);
        coordinator.handleSyncComplete('254');
        jest.advanceTimersByTime(2000);

        coordinator.handleSyncComplete('254');
        jest.advanceTimersByTime(60000);

        expect(refreshCount()).toBe(2);
    });

    it('tracks networks independently', () => {
        const coordinator = build();

        coordinator.handleSyncComplete('254');
        coordinator.handleSyncComplete('255');

        expect(refreshCount()).toBe(2);
        expect(haDiscovery.handleNetworkSyncComplete).toHaveBeenNthCalledWith(2, '255');
    });

    it('cancels a pending deferred refresh when cleared at shutdown', () => {
        const coordinator = build();
        coordinator.handleSyncComplete('254');
        jest.advanceTimersByTime(5000);
        coordinator.handleSyncComplete('254');

        coordinator.clearTimers();
        jest.advanceTimersByTime(120000);

        expect(refreshCount()).toBe(1);
    });

    it('reads collaborators at call time, so ones assigned after construction are used', () => {
        const coordinator = build();
        haDiscovery = null;
        initService = { resumeStoppedPolls: jest.fn() };

        expect(() => coordinator.handleSyncComplete('254')).not.toThrow();
        expect(initService.resumeStoppedPolls).toHaveBeenCalledWith('254');
    });
});
