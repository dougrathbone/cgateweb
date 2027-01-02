const CommandResponseProcessor = require('../src/commandResponseProcessor');
const CBusEvent = require('../src/cbusEvent');
const {
    CGATE_RESPONSE_OBJECT_STATUS,
    CGATE_RESPONSE_TREE_START,
    CGATE_RESPONSE_TREE_DATA,
    CGATE_RESPONSE_TREE_END
} = require('../src/constants');

describe('CommandResponseProcessor', () => {
    let processor;
    let mockEventPublisher;
    let mockHaDiscovery;
    let mockOnObjectStatus;
    let mockLogger;

    beforeEach(() => {
        mockEventPublisher = {
            publishEvent: jest.fn()
        };

        mockHaDiscovery = {
            handleTreeStart: jest.fn(),
            handleTreeData: jest.fn(),
            handleTreeEnd: jest.fn(),
            handleNetworkCreated: jest.fn(),
            handleNetworkRemoved: jest.fn(),
            handleNetworkSyncComplete: jest.fn()
        };

        mockOnObjectStatus = jest.fn();

        mockLogger = {
            info: jest.fn(),
            debug: jest.fn(),
            warn: jest.fn(),
            error: jest.fn(),
            isLevelEnabled: jest.fn(() => true)
        };

        processor = new CommandResponseProcessor({
            eventPublisher: mockEventPublisher,
            haDiscovery: mockHaDiscovery,
            onObjectStatus: mockOnObjectStatus,
            logger: mockLogger
        });
    });

    describe('network interface state (CNI) responses', () => {
        let onNetworkState;
        beforeEach(() => {
            onNetworkState = jest.fn();
            processor.onNetworkState = onNetworkState;
        });

        it('routes a 300 InterfaceState response to onNetworkState (not object status)', () => {
            processor.processLine('300 //5COGAN/254: InterfaceState=running');
            expect(onNetworkState).toHaveBeenCalledWith('254', { interfaceState: 'running' });
            expect(mockOnObjectStatus).not.toHaveBeenCalled();
            expect(mockEventPublisher.publishEvent).not.toHaveBeenCalled();
        });

        it('routes a 300 State response to onNetworkState', () => {
            processor.processLine('300 //5COGAN/254: State=ok');
            expect(onNetworkState).toHaveBeenCalledWith('254', { state: 'ok' });
        });

        it('routes a closed InterfaceState (CNI down)', () => {
            processor.processLine('300 //5COGAN/254: InterfaceState=closed');
            expect(onNetworkState).toHaveBeenCalledWith('254', { interfaceState: 'closed' });
        });

        it('still routes a real group object-status (with group address) to object status, not network state', () => {
            processor.processLine('300 //5COGAN/254/56/4: level=255');
            expect(onNetworkState).not.toHaveBeenCalled();
            // object-status path attempted (CBusEvent parse) — onObjectStatus or warn, but NOT network state
        });
    });

    describe('C-Gate greeting (201)', () => {
        it('passes the greeting to onGreeting', () => {
            const onGreeting = jest.fn();
            const p = new CommandResponseProcessor({
                eventPublisher: mockEventPublisher,
                onObjectStatus: mockOnObjectStatus,
                onGreeting,
                logger: mockLogger
            });

            p.processLine('201 Service ready: Clipsal C-Gate Version: v3.3.2 (build 1855) #cmd-syntax=1.0');

            expect(onGreeting).toHaveBeenCalledWith('Service ready: Clipsal C-Gate Version: v3.3.2 (build 1855) #cmd-syntax=1.0');
        });

        it('does not pass a 200 OK to onGreeting', () => {
            const onGreeting = jest.fn();
            const p = new CommandResponseProcessor({
                eventPublisher: mockEventPublisher,
                onObjectStatus: mockOnObjectStatus,
                onGreeting,
                logger: mockLogger
            });

            p.processLine('200 OK.');

            expect(onGreeting).not.toHaveBeenCalled();
        });

        it('handles a greeting without an onGreeting callback', () => {
            expect(() => processor.processLine('201 Service ready: Clipsal C-Gate Version: v3.3.2 (build 1855)')).not.toThrow();
        });
    });

    describe('processLine', () => {
        it('should log received line at debug level', () => {
            processor.processLine('200-OK');
            expect(mockLogger.debug).toHaveBeenCalledWith(expect.stringContaining('C-Gate Recv (Cmd): 200-OK'));
        });

        it('should parse and process valid response lines', () => {
            const parseSpy = jest.spyOn(processor, '_parseCommandResponseLine');
            const processSpy = jest.spyOn(processor, '_processCommandResponse');
            
            parseSpy.mockReturnValue({ responseCode: '200', statusData: 'OK' });
            
            processor.processLine('200-OK');
            
            expect(parseSpy).toHaveBeenCalledWith('200-OK');
            expect(processSpy).toHaveBeenCalledWith('200', 'OK');
        });

        it('should handle parsing errors gracefully', () => {
            const parseSpy = jest.spyOn(processor, '_parseCommandResponseLine');
            parseSpy.mockImplementation(() => { throw new Error('Parse error'); });
            
            processor.processLine('invalid-line');
            
            expect(mockLogger.error).toHaveBeenCalledWith(
                'Error processing command data line: Parse error',
                { line: 'invalid-line' }
            );
        });

        it('redacts keypad echoes when command-line processing throws', () => {
            const parseSpy = jest.spyOn(processor, '_parseCommandResponseLine');
            parseSpy.mockImplementation(() => { throw new Error('Parse error'); });
            const line = '200-OK security emulate_keypad //P/254/208 7';

            processor.processLine(line);

            expect(mockLogger.error).toHaveBeenCalledWith(
                'Error processing command data line: Parse error',
                expect.objectContaining({ line: expect.stringContaining('***') })
            );
            expect(mockLogger.error.mock.calls[0][1].line).not.toMatch(/emulate_keypad \S+\s+7\b/i);
        });

        it('should skip processing if parsing returns null', () => {
            const parseSpy = jest.spyOn(processor, '_parseCommandResponseLine');
            const processSpy = jest.spyOn(processor, '_processCommandResponse');
            
            parseSpy.mockReturnValue(null);
            
            processor.processLine('invalid-line');
            
            expect(processSpy).not.toHaveBeenCalled();
        });
    });

    describe('_parseCommandResponseLine', () => {
        it('should parse hyphen-separated response lines', () => {
            const result = processor._parseCommandResponseLine('200-OK');
            expect(result).toEqual({ responseCode: '200', statusData: 'OK' });
        });

        it('should parse object status lines with hyphens', () => {
            const line = '300-//SHAC/254/56/1: level=255';
            const result = processor._parseCommandResponseLine(line);
            expect(result).toEqual({ 
                responseCode: '300', 
                statusData: '//SHAC/254/56/1: level=255' 
            });
        });

        it('should parse space-separated response lines', () => {
            const result = processor._parseCommandResponseLine('200 OK');
            expect(result).toEqual({ responseCode: '200', statusData: 'OK' });
        });

        it('should handle multi-word status data with spaces', () => {
            const result = processor._parseCommandResponseLine('404 Object not found');
            expect(result).toEqual({ responseCode: '404', statusData: 'Object not found' });
        });

        it('should return null for invalid response codes', () => {
            expect(processor._parseCommandResponseLine('ABC-Invalid')).toBeNull();
            expect(processor._parseCommandResponseLine('99-TooShort')).toBeNull();
            expect(processor._parseCommandResponseLine('7000-TooLong')).toBeNull();
            expect(processor._parseCommandResponseLine('')).toBeNull();
        });

        it('should handle lines with only response code', () => {
            const result = processor._parseCommandResponseLine('200');
            expect(result).toEqual({ responseCode: '200', statusData: '' });
        });

        it('should trim whitespace from response parts', () => {
            const result = processor._parseCommandResponseLine('  200  -  OK  ');
            expect(result).toEqual({ responseCode: '200', statusData: 'OK' });
        });

        it('should log skipped non-response lines at debug level', () => {
            processor._parseCommandResponseLine('invalid-line');
            expect(mockLogger.debug).toHaveBeenCalledWith(
                expect.stringContaining('Skipping non-response line: invalid-line')
            );
        });

        it('should strip a leading C-Gate timestamp and parse the response code', () => {
            const result = processor._parseCommandResponseLine(
                '20251031-171409.874 803 cmd7 - Host:/127.0.0.1 opened command interface from port: 60052'
            );
            expect(result).toEqual({
                responseCode: '803',
                statusData: 'cmd7 - Host:/127.0.0.1 opened command interface from port: 60052'
            });
        });

        it('should not be fooled by hyphens in payload UUIDs', () => {
            const result = processor._parseCommandResponseLine(
                '20260504-193110.569 742 //PROJECT/254 c2211b00-28c1-103f-94b5-db702a32859b Network created type=cni address=192.168.0.100:10001'
            );
            expect(result).toEqual({
                responseCode: '742',
                statusData: '//PROJECT/254 c2211b00-28c1-103f-94b5-db702a32859b Network created type=cni address=192.168.0.100:10001'
            });
        });
    });

    describe('_processCommandResponse', () => {
        it('should route object status responses', () => {
            const processSpy = jest.spyOn(processor, '_processCommandObjectStatus');
            
            processor._processCommandResponse(CGATE_RESPONSE_OBJECT_STATUS, 'status data');
            
            expect(processSpy).toHaveBeenCalledWith('status data');
        });

        it('should route tree start responses to HA discovery', () => {
            processor._processCommandResponse(CGATE_RESPONSE_TREE_START, 'tree start data');
            
            expect(mockHaDiscovery.handleTreeStart).toHaveBeenCalledWith('tree start data');
        });

        it('routes tree responses to the unit OnlineStatus monitor while it claims the stream', () => {
            const monitor = {
                claimsTreeResponses: jest.fn(() => true),
                handleTreeStart: jest.fn(),
                handleTreeData: jest.fn(),
                handleTreeEnd: jest.fn()
            };
            processor.unitOnlineStatusMonitor = monitor;

            processor._processCommandResponse(CGATE_RESPONSE_TREE_START, 'detail start');
            processor._processCommandResponse(CGATE_RESPONSE_TREE_DATA, '<Unit/>');
            processor._processCommandResponse(CGATE_RESPONSE_TREE_END, 'detail end');

            expect(monitor.handleTreeStart).toHaveBeenCalledWith('detail start');
            expect(monitor.handleTreeData).toHaveBeenCalledWith('<Unit/>');
            expect(monitor.handleTreeEnd).toHaveBeenCalledWith('detail end');
            expect(mockHaDiscovery.handleTreeStart).not.toHaveBeenCalled();
            expect(mockHaDiscovery.handleTreeData).not.toHaveBeenCalled();
            expect(mockHaDiscovery.handleTreeEnd).not.toHaveBeenCalled();
        });

        it('should route tree data responses to HA discovery', () => {
            processor._processCommandResponse(CGATE_RESPONSE_TREE_DATA, 'tree data');
            
            expect(mockHaDiscovery.handleTreeData).toHaveBeenCalledWith('tree data');
        });

        it('should route tree end responses to HA discovery', () => {
            processor._processCommandResponse(CGATE_RESPONSE_TREE_END, 'tree end data');

            expect(mockHaDiscovery.handleTreeEnd).toHaveBeenCalledWith('tree end data');
        });

        it('should forward Network created system events to HA discovery', () => {
            processor._processCommandResponse(
                '742',
                '//PROJECT/254 c2211b00-28c1-103f-94b5-db702a32859b Network created type=cni address=192.168.0.100:10001'
            );
            expect(mockHaDiscovery.handleNetworkCreated).toHaveBeenCalledWith('254');
        });

        it('should report Network created to onNetworkCreated, even before HA discovery exists', () => {
            const onNetworkCreated = jest.fn();
            processor.onNetworkCreated = onNetworkCreated;
            processor.haDiscovery = null;
            processor._processCommandResponse(
                '742',
                '//1PINOTAG/254 ebef1fc0-82f7-103d-87d5-d4e749aa320b Network created type=serial address=ttyUSB0'
            );
            expect(onNetworkCreated).toHaveBeenCalledWith('254');
        });

        it('should not report Network removed to onNetworkCreated', () => {
            const onNetworkCreated = jest.fn();
            processor.onNetworkCreated = onNetworkCreated;
            processor._processCommandResponse('742', '//PROJECT/254 uuid Network removed');
            expect(onNetworkCreated).not.toHaveBeenCalled();
        });

        it('should ignore 742 events that are not Network created', () => {
            processor._processCommandResponse(
                '742',
                '//PROJECT - Tag information changed at tag address: //PROJECT/Installation oldtag: null newtag: null'
            );
            expect(mockHaDiscovery.handleNetworkCreated).not.toHaveBeenCalled();
        });

        it('should ignore Network created events without a parseable network id', () => {
            processor._processCommandResponse('742', 'Network created (malformed line)');
            expect(mockHaDiscovery.handleNetworkCreated).not.toHaveBeenCalled();
        });

        it('should not throw when haDiscovery is not yet initialized', () => {
            processor.haDiscovery = null;
            expect(() => {
                processor._processCommandResponse(
                    '742',
                    '//PROJECT/254 uuid Network created type=cni'
                );
            }).not.toThrow();
        });

        it('end-to-end: timestamped 742 line on processLine forwards to handleNetworkCreated', () => {
            processor.processLine(
                '20260504-193110.569 742 //12LESLIE/254 c2211b00-28c1-103f-94b5-db702a32859b Network created type=cni address=192.168.0.100:10001'
            );
            expect(mockHaDiscovery.handleNetworkCreated).toHaveBeenCalledWith('254');
        });

        it('should forward Network removed events to handleNetworkRemoved', () => {
            processor._processCommandResponse(
                '742',
                '//PROJECT/254 c2211b00-28c1-103f-94b5-db702a32859b Network removed'
            );
            expect(mockHaDiscovery.handleNetworkRemoved).toHaveBeenCalledWith('254');
            expect(mockHaDiscovery.handleNetworkCreated).not.toHaveBeenCalled();
        });

        it('should forward Network deleted events to handleNetworkRemoved', () => {
            processor._processCommandResponse(
                '742',
                '//PROJECT/254 uuid Network deleted'
            );
            expect(mockHaDiscovery.handleNetworkRemoved).toHaveBeenCalledWith('254');
        });

        it('should ignore network removal events without a parseable id', () => {
            processor._processCommandResponse('742', 'Network removed (malformed)');
            expect(mockHaDiscovery.handleNetworkRemoved).not.toHaveBeenCalled();
        });

        it('end-to-end: timestamped 742 Network removed forwards to handleNetworkRemoved', () => {
            processor.processLine(
                '20260505-101122.000 742 //12LESLIE/254 abc-uuid Network removed'
            );
            expect(mockHaDiscovery.handleNetworkRemoved).toHaveBeenCalledWith('254');
        });

        it('should forward 762 Network sync ok events to handleNetworkSyncComplete', () => {
            processor._processCommandResponse('762', '//PROJECT/254 Network sync ok');
            expect(mockHaDiscovery.handleNetworkSyncComplete).toHaveBeenCalledWith('254');
        });

        it('end-to-end: timestamped 762 line on processLine forwards to handleNetworkSyncComplete', () => {
            processor.processLine('20260718-123456.789 762 //MIDSTRM/254 Network sync ok');
            expect(mockHaDiscovery.handleNetworkSyncComplete).toHaveBeenCalledWith('254');
        });

        it('end-to-end: #e#-prefixed 762 line (digit event level) forwards to handleNetworkSyncComplete', () => {
            // Real capture (2026-07-20, C-Gate v3.3.2, session mode e6s0c0):
            // #e# 20260720-102130 762 //5COGAN/254 <OID> Network sync ok
            processor.processLine('#e# 20260720-102130 762 //5COGAN/254 cd6de380-3e2e-103f-802a-c8f0bd7df974 Network sync ok');
            expect(mockHaDiscovery.handleNetworkSyncComplete).toHaveBeenCalledWith('254');
        });

        it('end-to-end: timestamp without milliseconds still parses', () => {
            processor.processLine('20260718-123456 762 //MIDSTRM/254 Network sync ok');
            expect(mockHaDiscovery.handleNetworkSyncComplete).toHaveBeenCalledWith('254');
        });

        it('end-to-end: #s# and #c# prefixed lines parse their response code too', () => {
            // With s1/c1 modes the status/config channels arrive prefixed; the
            // parser must not drop them before the response-code dispatch.
            const okSpy = jest.spyOn(processor, '_processCommandObjectStatus');
            processor.processLine('#s# 20260720-102131 300 //MIDSTRM/254/56/1: level=255');
            expect(okSpy).toHaveBeenCalled();
        });

        it('should ignore 762 events without a parseable network id', () => {
            processor._processCommandResponse('762', 'Network sync ok');
            expect(mockHaDiscovery.handleNetworkSyncComplete).not.toHaveBeenCalled();
        });

        it('should invoke onNetworkSyncComplete with the parsed network id on 762', () => {
            const onNetworkSyncComplete = jest.fn();
            processor.onNetworkSyncComplete = onNetworkSyncComplete;
            processor._processCommandResponse('762', '//PROJECT/254 Network sync ok');
            expect(onNetworkSyncComplete).toHaveBeenCalledWith('254');
        });

        it('dispatches a 762 once, to the callback, when one is wired', () => {
            // The callback owner runs every post-sync effect (discovery
            // included) and rate-limits them per network. Refreshing discovery
            // from here as well doubled the tree re-fetches and escaped that
            // limit, which is how one flapping interface became a flood.
            const onNetworkSyncComplete = jest.fn();
            processor.onNetworkSyncComplete = onNetworkSyncComplete;
            processor._processCommandResponse('762', '//PROJECT/254 Network sync ok');
            expect(onNetworkSyncComplete).toHaveBeenCalledWith('254');
            expect(onNetworkSyncComplete).toHaveBeenCalledTimes(1);
            expect(mockHaDiscovery.handleNetworkSyncComplete).not.toHaveBeenCalled();
        });

        it('should invoke onNetworkSyncComplete on 762 even with discovery disabled (haDiscovery null)', () => {
            // MQTT-only installs still need their state topics repopulated
            // after a network sync; the callback must not depend on discovery.
            const onNetworkSyncComplete = jest.fn();
            processor.onNetworkSyncComplete = onNetworkSyncComplete;
            processor.haDiscovery = null;
            expect(() => {
                processor._processCommandResponse('762', '//PROJECT/254 Network sync ok');
            }).not.toThrow();
            expect(onNetworkSyncComplete).toHaveBeenCalledWith('254');
        });

        it('should not throw on 762 when haDiscovery is not yet initialized', () => {
            processor.haDiscovery = null;
            expect(() => {
                processor._processCommandResponse('762', '//PROJECT/254 Network sync ok');
            }).not.toThrow();
        });

        it('should leave other 7xx events untouched', () => {
            processor._processCommandResponse('740', '//PROJECT/254 Opened cbus network');
            expect(mockHaDiscovery.handleNetworkSyncComplete).not.toHaveBeenCalled();
        });

        it('should route 4xx error responses', () => {
            const errorSpy = jest.spyOn(processor, '_processCommandErrorResponse');
            
            processor._processCommandResponse('404', 'Not found');
            
            expect(errorSpy).toHaveBeenCalledWith('404', 'Not found');
        });

        it('should route 5xx error responses', () => {
            const errorSpy = jest.spyOn(processor, '_processCommandErrorResponse');

            processor._processCommandResponse('500', 'Internal error');

            expect(errorSpy).toHaveBeenCalledWith('500', 'Internal error');
        });

        it('should skip default error routing when networkDiscoveryHandler claims response', () => {
            const errorSpy = jest.spyOn(processor, '_processCommandErrorResponse');
            processor.networkDiscoveryHandler = jest.fn(() => true);

            processor._processCommandResponse('402', 'Operation not supported');

            expect(processor.networkDiscoveryHandler).toHaveBeenCalledWith('402', 'Operation not supported');
            expect(errorSpy).not.toHaveBeenCalled();
        });

        it('should still route to default when networkDiscoveryHandler returns falsy', () => {
            const errorSpy = jest.spyOn(processor, '_processCommandErrorResponse');
            processor.networkDiscoveryHandler = jest.fn(() => false);

            processor._processCommandResponse('500', 'Internal error');

            expect(errorSpy).toHaveBeenCalledWith('500', 'Internal error');
        });

        it('should log C-Gate 200 OK at debug level', () => {
            processor._processCommandResponse('200', 'OK');
            
            expect(mockLogger.debug).toHaveBeenCalledWith(
                expect.stringContaining('C-Gate info 200: OK')
            );
        });

        it('should log C-Gate 201 Service ready at debug level', () => {
            processor._processCommandResponse('201', 'Service ready: Schneider Electric C-Gate Version: v3.6.0');
            
            expect(mockLogger.debug).toHaveBeenCalledWith(
                expect.stringContaining('C-Gate info 201: Service ready')
            );
        });

        it('logs command-interface open and close as session events, not unhandled', () => {
            processor._processCommandResponse('803', 'cmd17 - Host:/172.16.17.73 opened command interface from port: 56297');
            processor._processCommandResponse('804', 'cmd15 - Host:/172.16.17.73 closed command interface from port: 12058');

            expect(mockLogger.debug).toHaveBeenCalledWith(
                'C-Gate session opened: cmd17 - Host:/172.16.17.73 opened command interface from port: 56297'
            );
            expect(mockLogger.debug).toHaveBeenCalledWith(
                'C-Gate session closed: cmd15 - Host:/172.16.17.73 closed command interface from port: 12058'
            );
            expect(mockLogger.debug).not.toHaveBeenCalledWith(expect.stringContaining('Unhandled C-Gate response 803'));
            expect(mockLogger.debug).not.toHaveBeenCalledWith(expect.stringContaining('Unhandled C-Gate response 804'));
        });

        it('logs a pooled 803 burst once', () => {
            const payload = 'cmd17 - Host:/172.16.17.73 opened command interface from port: 56297';
            processor._processCommandResponse('803', payload);
            processor._processCommandResponse('803', payload);
            processor._processCommandResponse('803', payload);

            const sessionLogs = mockLogger.debug.mock.calls.filter((c) => String(c[0]).startsWith('C-Gate session opened:'));
            expect(sessionLogs).toHaveLength(1);
        });

        it('logs every copy of a session notice when the configured window is 0', () => {
            const unbatched = new CommandResponseProcessor({
                eventPublisher: mockEventPublisher,
                haDiscovery: mockHaDiscovery,
                onObjectStatus: mockOnObjectStatus,
                logger: mockLogger,
                sessionEventCoalesceMs: 0
            });
            const payload = 'cmd17 - Host:/172.16.17.73 opened command interface from port: 56297';
            unbatched._processCommandResponse('803', payload);
            unbatched._processCommandResponse('803', payload);
            unbatched._processCommandResponse('803', payload);

            const sessionLogs = mockLogger.debug.mock.calls.filter((c) => String(c[0]).startsWith('C-Gate session opened:'));
            expect(sessionLogs).toHaveLength(3);
        });

        it('logs a session notice again once the configured window has passed', () => {
            const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(1000);
            try {
                const windowed = new CommandResponseProcessor({
                    eventPublisher: mockEventPublisher,
                    haDiscovery: mockHaDiscovery,
                    onObjectStatus: mockOnObjectStatus,
                    logger: mockLogger,
                    sessionEventCoalesceMs: 500
                });
                const payload = 'cmd17 - Host:/172.16.17.73 opened command interface from port: 56297';
                windowed._processCommandResponse('803', payload);
                nowSpy.mockReturnValue(1400);
                windowed._processCommandResponse('803', payload);
                nowSpy.mockReturnValue(1600);
                windowed._processCommandResponse('803', payload);

                const sessionLogs = mockLogger.debug.mock.calls.filter((c) => String(c[0]).startsWith('C-Gate session opened:'));
                expect(sessionLogs).toHaveLength(2);
            } finally {
                nowSpy.mockRestore();
            }
        });

        it('should log other unhandled response codes at debug level', () => {
            processor._processCommandResponse('100', 'Info response');
            
            expect(mockLogger.debug).toHaveBeenCalledWith(
                expect.stringContaining('Unhandled C-Gate response 100: Info response')
            );
        });

        describe('haDiscovery null guard (race condition protection)', () => {
            let processorWithNullHaDiscovery;

            beforeEach(() => {
                processorWithNullHaDiscovery = new CommandResponseProcessor({
                    eventPublisher: mockEventPublisher,
                    haDiscovery: null, // Simulates race condition before _handleAllConnected
                    onObjectStatus: mockOnObjectStatus,
                    logger: mockLogger
                });
            });

            it('should buffer tree responses and replay them when haDiscovery is set', () => {
                expect(() => {
                    processorWithNullHaDiscovery._processCommandResponse(CGATE_RESPONSE_TREE_START, 'tree start data');
                    processorWithNullHaDiscovery._processCommandResponse(CGATE_RESPONSE_TREE_DATA, 'tree data');
                    processorWithNullHaDiscovery._processCommandResponse(CGATE_RESPONSE_TREE_END, 'tree end data');
                }).not.toThrow();

                // Messages are buffered, not dropped
                expect(processorWithNullHaDiscovery._pendingTreeMessages).toHaveLength(3);

                // Setting haDiscovery replays the buffered messages
                const mockHaDiscovery = {
                    handleTreeStart: jest.fn(),
                    handleTreeData: jest.fn(),
                    handleTreeEnd: jest.fn()
                };
                processorWithNullHaDiscovery.haDiscovery = mockHaDiscovery;

                expect(mockHaDiscovery.handleTreeStart).toHaveBeenCalledWith('tree start data');
                expect(mockHaDiscovery.handleTreeData).toHaveBeenCalledWith('tree data');
                expect(mockHaDiscovery.handleTreeEnd).toHaveBeenCalledWith('tree end data');
                expect(processorWithNullHaDiscovery._pendingTreeMessages).toHaveLength(0);
            });

            it('discards the whole pending tree when the buffer is full and does not replay it', () => {
                const capped = new CommandResponseProcessor({
                    eventPublisher: mockEventPublisher,
                    haDiscovery: null,
                    onObjectStatus: mockOnObjectStatus,
                    logger: mockLogger,
                    maxPendingTreeMessages: 2
                });
                capped._processCommandResponse(CGATE_RESPONSE_TREE_START, 'start');
                capped._processCommandResponse(CGATE_RESPONSE_TREE_DATA, 'data-1');
                capped._processCommandResponse(CGATE_RESPONSE_TREE_DATA, 'data-2');
                capped._processCommandResponse(CGATE_RESPONSE_TREE_DATA, 'data-3');
                capped._processCommandResponse(CGATE_RESPONSE_TREE_END, 'end');

                expect(capped._pendingTreeMessages).toHaveLength(0);
                expect(mockLogger.warn).toHaveBeenCalledTimes(1);
                expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('Discarding incomplete TREEXML'));

                const mockHaDiscovery = {
                    handleTreeStart: jest.fn(),
                    handleTreeData: jest.fn(),
                    handleTreeEnd: jest.fn()
                };
                capped.haDiscovery = mockHaDiscovery;
                expect(mockHaDiscovery.handleTreeStart).not.toHaveBeenCalled();
                expect(mockHaDiscovery.handleTreeData).not.toHaveBeenCalled();
                expect(mockHaDiscovery.handleTreeEnd).not.toHaveBeenCalled();
            });

            it('buffers a later complete tree after discarding one that overflowed', () => {
                const capped = new CommandResponseProcessor({
                    eventPublisher: mockEventPublisher,
                    haDiscovery: null,
                    onObjectStatus: mockOnObjectStatus,
                    logger: mockLogger,
                    maxPendingTreeMessages: 3
                });
                capped._processCommandResponse(CGATE_RESPONSE_TREE_START, 'start-1');
                capped._processCommandResponse(CGATE_RESPONSE_TREE_DATA, 'data-1');
                capped._processCommandResponse(CGATE_RESPONSE_TREE_DATA, 'data-2');
                capped._processCommandResponse(CGATE_RESPONSE_TREE_DATA, 'overflow');
                capped._processCommandResponse(CGATE_RESPONSE_TREE_END, 'end-1');

                capped._processCommandResponse(CGATE_RESPONSE_TREE_START, 'start-2');
                capped._processCommandResponse(CGATE_RESPONSE_TREE_DATA, 'data-2');
                capped._processCommandResponse(CGATE_RESPONSE_TREE_END, 'end-2');

                expect(capped._pendingTreeMessages).toEqual([
                    { code: CGATE_RESPONSE_TREE_START, data: 'start-2' },
                    { code: CGATE_RESPONSE_TREE_DATA, data: 'data-2' },
                    { code: CGATE_RESPONSE_TREE_END, data: 'end-2' }
                ]);

                const mockHaDiscovery = {
                    handleTreeStart: jest.fn(),
                    handleTreeData: jest.fn(),
                    handleTreeEnd: jest.fn()
                };
                capped.haDiscovery = mockHaDiscovery;
                expect(mockHaDiscovery.handleTreeStart).toHaveBeenCalledTimes(1);
                expect(mockHaDiscovery.handleTreeStart).toHaveBeenCalledWith('start-2');
                expect(mockHaDiscovery.handleTreeData).toHaveBeenCalledWith('data-2');
                expect(mockHaDiscovery.handleTreeEnd).toHaveBeenCalledWith('end-2');
            });

            it('should still process object status when haDiscovery is null', () => {
                const statusData = '//SHAC/254/56/1: level=255';
                
                expect(() => {
                    processorWithNullHaDiscovery._processCommandObjectStatus(statusData);
                }).not.toThrow();
                
                expect(mockEventPublisher.publishEvent).toHaveBeenCalled();
            });
        });
    });

    describe('_processCommandObjectStatus', () => {
        it('should process valid object status events', () => {
            const statusData = '//SHAC/254/56/1: level=255';
            
            processor._processCommandObjectStatus(statusData);
            
            expect(mockEventPublisher.publishEvent).toHaveBeenCalledWith(
                expect.any(CBusEvent),
                '(Cmd)'
            );
            expect(mockOnObjectStatus).toHaveBeenCalledWith(expect.any(CBusEvent));
        });

        it('asks HA discovery about an unlisted lighting group on a command-port status', () => {
            mockHaDiscovery.ensureUnlistedGroupDiscovery = jest.fn();
            processor._processCommandObjectStatus('//SHAC/254/56/251: level=255');
            expect(mockHaDiscovery.ensureUnlistedGroupDiscovery).toHaveBeenCalledWith('254', '56', '251');
        });

        it('does not throw when unlisted-group discovery is not on the HA discovery object', () => {
            expect(() => processor._processCommandObjectStatus('//SHAC/254/56/1: level=255')).not.toThrow();
            expect(mockEventPublisher.publishEvent).toHaveBeenCalled();
        });

        it('should warn about invalid object status data', () => {
            const statusData = 'invalid status data';
            
            processor._processCommandObjectStatus(statusData);
            
            expect(mockEventPublisher.publishEvent).not.toHaveBeenCalled();
            expect(mockOnObjectStatus).not.toHaveBeenCalled();
            expect(mockLogger.warn).toHaveBeenCalledWith(
                expect.stringContaining('Could not parse object status: invalid status data')
            );
        });

        it('should handle missing onObjectStatus callback gracefully', () => {
            const processorWithoutCallback = new CommandResponseProcessor({
                eventPublisher: mockEventPublisher,
                haDiscovery: mockHaDiscovery,
                onObjectStatus: null,
                logger: mockLogger
            });
            
            const statusData = '//SHAC/254/56/1: level=255';
            
            expect(() => {
                processorWithoutCallback._processCommandObjectStatus(statusData);
            }).not.toThrow();
            
            expect(mockEventPublisher.publishEvent).toHaveBeenCalled();
        });
    });

    describe('_processCommandErrorResponse', () => {
        it('should log error with appropriate hint for known error codes', () => {
            const errorCases = [
                { code: '400', hint: '(Bad Request/Syntax Error)' },
                { code: '406', hint: '(Not Acceptable - Invalid Parameter Value)' },
                { code: '500', hint: '(Internal Server Error)' },
                { code: '503', hint: '(Service Unavailable)' }
            ];
            const warnCases = [
                { code: '401', hint: '(Object Not Found or Unauthorized)' },
                { code: '404', hint: '(Not Found - Check Object Path)' }
            ];

            errorCases.forEach(({ code, hint }) => {
                processor._processCommandErrorResponse(code, 'Error details');
                expect(mockLogger.error).toHaveBeenCalledWith(
                    expect.stringContaining(`C-Gate Command Error ${code}: ${hint} - Error details`)
                );
            });

            warnCases.forEach(({ code, hint }) => {
                processor._processCommandErrorResponse(code, 'Error details');
                expect(mockLogger.warn).toHaveBeenCalledWith(
                    expect.stringContaining(`C-Gate Command Error ${code}: ${hint} - Error details`)
                );
            });
        });

        it('redacts keypad digits and LOGIN passwords in the error body', () => {
            processor._processCommandErrorResponse(
                '400',
                'security emulate_keypad //P/254/208 7'
            );
            expect(mockLogger.error.mock.calls[0][0]).toContain('***');
            expect(mockLogger.error.mock.calls[0][0]).not.toMatch(/emulate_keypad \S+\s+7\b/i);

            mockLogger.error.mockClear();
            processor._processCommandErrorResponse('401', 'LOGIN admin hunter2');
            expect(mockLogger.warn.mock.calls.some((c) => String(c[0]).includes('hunter2'))).toBe(false);
            expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('LOGIN admin ***'));
        });

        // 408 is what C-Gate answers with when it accepted the command but
        // could not carry it out on the bus - the code an operator sees for
        // every light while the CNI is down. It used to print bare.
        it('explains a 408 as a failure on the C-Bus side', () => {
            processor._processCommandErrorResponse('408', 'Operation failed: //5COGAN/254/56/8');
            expect(mockLogger.error).toHaveBeenCalledWith(
                expect.stringContaining('could not complete this on the C-Bus network')
            );
        });

        it('names a down C-Bus interface as the reason a command failed', () => {
            const p = new CommandResponseProcessor({
                eventPublisher: mockEventPublisher,
                onObjectStatus: mockOnObjectStatus,
                getNetworkInterfaceState: (networkId) => (
                    networkId === '254' ? { online: false, interfaceState: 'closed' } : null
                ),
                logger: mockLogger
            });

            p._processCommandErrorResponse('408', 'Operation failed: //5COGAN/254/56/8');

            const message = mockLogger.error.mock.calls[0][0];
            expect(message).toContain("C-Bus network 254's interface is down (InterfaceState=closed)");
        });

        it('says nothing about the interface when it is up', () => {
            const p = new CommandResponseProcessor({
                eventPublisher: mockEventPublisher,
                onObjectStatus: mockOnObjectStatus,
                getNetworkInterfaceState: () => ({ online: true, interfaceState: 'running' }),
                logger: mockLogger
            });

            p._processCommandErrorResponse('408', 'Operation failed: //5COGAN/254/56/8');

            expect(mockLogger.error.mock.calls[0][0]).not.toContain('interface is down');
        });

        describe('repeated identical errors', () => {
            function processorWith(windowMs) {
                return new CommandResponseProcessor({
                    eventPublisher: mockEventPublisher,
                    onObjectStatus: mockOnObjectStatus,
                    errorRepeatWindowMs: windowMs,
                    logger: mockLogger
                });
            }

            it('logs the first and counts the rest, reporting the count on the next one', () => {
                jest.useFakeTimers();
                try {
                    const p = processorWith(60000);
                    const detail = 'Operation failed: //5COGAN/254/56/8';

                    for (let i = 0; i < 50; i++) p._processCommandErrorResponse('408', detail);
                    expect(mockLogger.error).toHaveBeenCalledTimes(1);

                    jest.advanceTimersByTime(60001);
                    p._processCommandErrorResponse('408', detail);

                    expect(mockLogger.error).toHaveBeenCalledTimes(2);
                    expect(mockLogger.error.mock.calls[1][0]).toContain('plus 49 identical error(s)');
                } finally {
                    jest.useRealTimers();
                }
            });

            it('never collapses two different errors into one another', () => {
                const p = processorWith(60000);
                p._processCommandErrorResponse('408', 'Operation failed: //5COGAN/254/56/8');
                p._processCommandErrorResponse('408', 'Operation failed: //5COGAN/254/56/9');
                expect(mockLogger.error).toHaveBeenCalledTimes(2);
            });

            it('still fires onCommandError for every occurrence, logged or not', () => {
                // The 401 poll-stopping logic hangs off this callback, so
                // collapsing the log must not collapse the callback.
                const onCommandError = jest.fn();
                const p = processorWith(60000);
                p.onCommandError = onCommandError;

                for (let i = 0; i < 5; i++) p._processCommandErrorResponse('408', 'Operation failed: //P/254/56/8');

                expect(mockLogger.error).toHaveBeenCalledTimes(1);
                expect(onCommandError).toHaveBeenCalledTimes(5);
            });

            it('logs every occurrence when the window is zero', () => {
                const p = processorWith(0);
                for (let i = 0; i < 3; i++) p._processCommandErrorResponse('408', 'Operation failed: //P/254/56/8');
                expect(mockLogger.error).toHaveBeenCalledTimes(3);
            });
        });

        it('should log error without hint for unknown error codes', () => {
            processor._processCommandErrorResponse('499', 'Unknown error');

            expect(mockLogger.error).toHaveBeenCalledWith(
                expect.stringContaining('C-Gate Command Error 499: - Unknown error')
            );
        });

        it('should handle empty status data', () => {
            processor._processCommandErrorResponse('404', '');

            expect(mockLogger.warn).toHaveBeenCalledWith(
                expect.stringContaining('No details provided')
            );
        });

        it('should handle null status data', () => {
            processor._processCommandErrorResponse('404', null);

            expect(mockLogger.warn).toHaveBeenCalledWith(
                expect.stringContaining('No details provided')
            );
        });

        // #51: the PIN reached the log through this raw echo, not through any
        // security code path. Asserted here rather than only on the helper,
        // because the leak was a missing call site.
        it('redacts a keypad PIN from the raw command debug log', () => {
            const p = new CommandResponseProcessor({
                eventPublisher: mockEventPublisher,
                haDiscovery: mockHaDiscovery,
                onObjectStatus: mockOnObjectStatus,
                logger: mockLogger
            });
            p.processLine('security emulate_keypad //MIDSTRM/254/208 $31 #sourceunit=0 sessionId=cmd9');
            const logged = mockLogger.debug.mock.calls.flat().join(' ');
            expect(logged).not.toContain('$31');
            expect(logged).toContain('***');
            // Still useful for debugging: address and session survive.
            expect(logged).toContain('//MIDSTRM/254/208');
            expect(logged).toContain('sessionId=cmd9');
        });

        it('should invoke onCommandError callback when set', () => {
            const onCommandError = jest.fn();
            const p = new CommandResponseProcessor({
                eventPublisher: mockEventPublisher,
                haDiscovery: mockHaDiscovery,
                onObjectStatus: mockOnObjectStatus,
                onCommandError,
                logger: mockLogger
            });
            p._processCommandErrorResponse('401', 'Bad object or device ID: //CLIPSAL/254/203/* (Object not found)');
            expect(onCommandError).toHaveBeenCalledWith('401', 'Bad object or device ID: //CLIPSAL/254/203/* (Object not found)');
        });

        // #51: ha_discovery_cover_app_id defaults to 203, so an install with no
        // cover groups warned on every startup and every poll. The explanation
        // replaces the warning — but only the warning.
        describe('401 for an application with no groups', () => {
            const EMPTY_APP = 'Bad object or device ID: //MIDSTRM/254/203/* (Object not found)';

            function processor(onCommandError = jest.fn()) {
                return new CommandResponseProcessor({
                    eventPublisher: mockEventPublisher,
                    haDiscovery: mockHaDiscovery,
                    onObjectStatus: mockOnObjectStatus,
                    onCommandError,
                    logger: mockLogger
                });
            }

            it('explains it at INFO instead of warning', () => {
                processor()._processCommandErrorResponse('401', EMPTY_APP);
                expect(mockLogger.warn).not.toHaveBeenCalled();
                expect(mockLogger.info).toHaveBeenCalledWith(
                    expect.stringContaining('application 203 has no groups on network 254')
                );
            });

            it('says it once, however many polls hit it', () => {
                const p = processor();
                for (let i = 0; i < 5; i++) p._processCommandErrorResponse('401', EMPTY_APP);
                expect(mockLogger.info).toHaveBeenCalledTimes(1);
                expect(mockLogger.warn).not.toHaveBeenCalled();
            });

            it('still reports each distinct application', () => {
                const p = processor();
                p._processCommandErrorResponse('401', EMPTY_APP);
                p._processCommandErrorResponse('401', 'Bad object or device ID: //MIDSTRM/254/220/* (Object not found)');
                expect(mockLogger.info).toHaveBeenCalledTimes(2);
            });

            // The callback is what stops the periodic poll for the empty app,
            // so quietening the log must not quieten that.
            it('still fires onCommandError so the poll gets stopped', () => {
                const onCommandError = jest.fn();
                processor(onCommandError)._processCommandErrorResponse('401', EMPTY_APP);
                expect(onCommandError).toHaveBeenCalledWith('401', EMPTY_APP);
            });

            it('leaves a genuine 401 for a single object warning as before', () => {
                // No trailing /*: this is a real missing object, not an empty
                // application, and the operator should still see it.
                processor()._processCommandErrorResponse('401', 'Bad object or device ID: //MIDSTRM/254/56/99 (Object not found)');
                expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('C-Gate Command Error 401'));
            });

            // #122: C-Gate had not loaded network 254 yet. That says nothing
            // about whether lighting has groups.
            it('does not call a network-not-found wildcard an empty application', () => {
                const NOT_LOADED = 'Bad object or device ID: //1PINOTAG/254/56/* (Network not found)';
                const onCommandError = jest.fn();
                processor(onCommandError)._processCommandErrorResponse('401', NOT_LOADED);
                expect(mockLogger.info).not.toHaveBeenCalledWith(expect.stringContaining('has no groups'));
                expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('Network not found'));
                expect(onCommandError).toHaveBeenCalledWith('401', NOT_LOADED);
            });
        });

        it('should not throw when onCommandError is not set', () => {
            expect(() => {
                processor._processCommandErrorResponse('401', 'Some error');
            }).not.toThrow();
        });
    });
});
