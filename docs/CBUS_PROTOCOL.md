# C-Bus Protocol Documentation

This document provides an overview of the C-Bus protocol as implemented in cgateweb, focusing on the interaction between the bridge and Clipsal C-Gate server.

## Overview

C-Bus is a microprocessor-based control and management system for buildings and homes. The cgateweb bridge communicates with C-Gate (Clipsal's C-Bus gateway software) via TCP sockets to control lighting, blinds, triggers, and other devices.

## Architecture

```
┌─────────────────┐    TCP/IP     ┌─────────────────┐    C-Bus     ┌─────────────────┐
│   cgateweb      │◄─────────────►│    C-Gate       │◄────────────►│   C-Bus Network │
│   (Bridge)      │               │   (Gateway)     │               │   (Devices)     │
└─────────────────┘               └─────────────────┘               └─────────────────┘
        ▲                                                                      
        │ MQTT                                                                
        ▼                                                                    
┌─────────────────┐                                                          
│  MQTT Broker    │                                                          
│ (Home Assistant)│                                                          
└─────────────────┘                                                          
```

## C-Gate Connection Types

### Command Connection (Port 20023)
- **Purpose**: Send commands to C-Bus devices
- **Protocol**: Request/Response over TCP
- **Connection Pool**: Uses multiple persistent connections for performance
- **Examples**: Turn lights on/off, set dimmer levels, control blinds

### Event Connection (Port 20025) 
- **Purpose**: Receive real-time events from C-Bus network
- **Protocol**: Streaming event notifications over TCP
- **Single Connection**: One persistent connection for event monitoring
- **Examples**: Device state changes, motion sensor triggers, switch presses

## C-Bus Addressing

C-Bus uses a hierarchical addressing scheme:

```
//<project>/<network>/<application>/<group>
//MyHome/254/56/4
```

- **Project**: C-Gate project name (e.g., "MyHome", "SHAC")
- **Network**: Network number (typically 254 for standard installations)
- **Application**: Application ID that defines device type
  - `56` = Lighting Application
  - `202` = Trigger Application  
  - `203` = Enable Control Application (blinds/curtains)
- **Group**: Individual device/group address (1-255)

## Application Types

### Lighting Application (56)
Controls lighting devices including on/off switches and dimmers.

**Commands:**
- `ON <group>` - Turn light on (255 level)
- `OFF <group>` - Turn light off (0 level)  
- `RAMP <group> <level>` - Set dimmer level (0-255)
- `RAMP <group> <level> <rate>` - Ramp to level over time

**Events:**
- `lighting on <network>/<app>/<group>` - Light turned on
- `lighting off <network>/<app>/<group>` - Light turned off
- `lighting ramp <network>/<app>/<group> <level>` - Light dimmed to level

### Enable Control Application (203)
Controls motorized devices like blinds, curtains, and garage doors.

**Commands:**
- `ON <group>` - Start opening/raising (fully open)
- `OFF <group>` - Start closing/lowering (fully closed)
- `RAMP <group> <level>` - Set position level (0-255, where 0=closed, 255=open)
- `TERMINATERAMP <group>` - Stop movement at current position
- `ENABLE SET //{project}/{net}/{app}/{group} <0-255>` - Set the native Enable Control byte (MQTT `.../set`; opt-in via `cbus_enable_control_app_id`)
- `ENABLE LABEL //{project}/{net}/{app} <language> <group> hex <bytes>` - Set the group label (MQTT `.../label`; UTF-8 hex, language 1)
- `ENABLE REMOVE //{project}/{net}/{app}/{group}` - Delete the C-Gate group object (MQTT `.../remove` with payload `ON`)

**Events:**
- `enable on <network>/<app>/<group>` - Cover fully opened
- `enable off <network>/<app>/<group>` - Cover fully closed
- `enable ramp <network>/<app>/<group> <level>` - Cover at position level

### Trigger Control Application (202 / $CA)
Sends Trigger Control action selectors (discrete 0–255 values, not lighting brightness).
C-Gate's write verb is `TRIGGER EVENT <address> <action-selector>` (or `N%` for the percent form).
ON/OFF are not supported on this application.

**Events (typical SCP):**
- `trigger event <network>/<app>/<group> <selector>` — action selector fired (also seen as lighting-style on/off in some streams)

### Air Conditioning Application (172)
Native C-Bus HVAC thermostats. Unlike the apps above, C-Gate emits these as
`[# ]aircon <verb> //<project>/<net>/172 …` event lines (often comment-prefixed),
keyed by the thermostat's source unit. Decoded fields, the mode-code table, the
plant-status bitmask, the Fan-Only setpoint sentinel, and the full code map are
documented separately — see [`HVAC_INVESTIGATION.md`](./HVAC_INVESTIGATION.md).

## Command Protocol

### Command Format
C-Gate commands follow this general format:
```
<COMMAND> <PATH> [<PARAMETERS>]\n
```

### Common Commands

#### GET Command
Retrieves current device states:
```
GET //MyHome/254/56/4 level
GET //MyHome/254/56/* level    // All devices in application
```

#### ON/OFF Commands  
Controls binary devices:
```
ON //MyHome/254/56/4
OFF //MyHome/254/56/4
```

#### RAMP Command
Controls dimmer devices:
```
RAMP //MyHome/254/56/4 128           // Set to 50% (128/255)
RAMP //MyHome/254/56/4 255 2s        // Ramp to 100% over 2 seconds
```

#### TREE Command
Retrieves network topology:
```
TREEXML 254    // Get XML description of network 254
```

### Response Format
C-Gate responses include status codes:
```
200 OK: <response_data>          // Success
400 Bad Request: <error_detail>  // Invalid command
404 Not Found: <error_detail>    // Device not found
```

## Event Protocol

### Event Format
Events are streamed continuously in this format:
```
<device_type> <action> <network>/<application>/<group> [<level>]
```

### Event Examples
```
lighting on 254/56/4                 // Light 4 turned on
lighting ramp 254/56/4 128           // Light 4 dimmed to 50%
trigger event 254/202/10 2           // Trigger Control action selector 2
enable on 254/203/2                  // Blind started opening
```

## MQTT Integration

### Topic Structure
MQTT topics follow this pattern:
```
cbus/write/<network>/<app>/<group>/<command>    // Commands TO C-Bus
cbus/read/<network>/<app>/<group>/state         // Status FROM C-Bus
cbus/read/<network>/<app>/<group>/level         // Level FROM C-Bus (0-100% for lighting)
cbus/read/<network>/<app>/<group>/position      // Cover position FROM C-Bus (0-100%)
cbus/read/<network>/<app>/<group>/event         // Trigger event JSON (not retained)
cbus/read/<network>/<app>/<group>/action_selector // Trigger action selector 0-255 (retained)
```

### Command Translation
MQTT commands are translated to C-Gate commands:

| MQTT Topic | MQTT Payload | C-Gate Command |
|------------|--------------|----------------|
| `cbus/write/254/56/4/switch` | `ON` | `ON //Project/254/56/4` |
| `cbus/write/254/56/4/switch` | `OFF` | `OFF //Project/254/56/4` |
| `cbus/write/254/56/4/ramp` | `50` | `RAMP //Project/254/56/4 128` |
| `cbus/write/254/56/4/ramp` | `75,2s` | `RAMP //Project/254/56/4 191 2s` |
| `cbus/write/254/56/4/ramp` | `{"state":"ON","brightness":75,"transition":2}` | `RAMP //Project/254/56/4 191 2s` |
| `cbus/write/254/56/4/ramp` | `{"state":"OFF","transition":2}` | `RAMP //Project/254/56/4 0 2s` |
| `cbus/write/254/203/1/position` | `50` | `RAMP //Project/254/203/1 128` |
| `cbus/write/254/203/1/stop` | `STOP` | `TERMINATERAMP //Project/254/203/1` |
| `cbus/write/254/202/18/trigger` | `2` | `TRIGGER EVENT //Project/254/202/18 2` |
| `cbus/write/254/202/18/trigger` | `ON` | `TRIGGER EVENT //Project/254/202/18 255` |
| `cbus/write/254/202/18/trigger` | `50%` | `TRIGGER EVENT //Project/254/202/18 128` |
| `cbus/write/254/202/18/trigger` | `{"level":2}` | `TRIGGER EVENT //Project/254/202/18 2` |

Numeric trigger payloads are **action selectors 0–255**, not lighting percent. Append `%` only when you want the C-Gate percent form. There is no `…/level` write command for triggers.

### Event Translation  
C-Bus events are published to MQTT:

| C-Bus Event | MQTT Topic | MQTT Payload |
|-------------|------------|--------------|
| `lighting on 254/56/4` | `cbus/read/254/56/4/state` | `ON` |
| `lighting ramp 254/56/4 128` | `cbus/read/254/56/4/level` | `50` |
| `enable ramp 254/203/1 128` | `cbus/read/254/203/1/position` | `50` |
| `enable on 254/203/1` | `cbus/read/254/203/1/state` | `ON` |
| Trigger Control level N on 254/202/18 | `cbus/read/254/202/18/event` | `{"event_type":"trigger","level":N}` (not retained) |
| (same) | `cbus/read/254/202/18/action_selector` | `N` (retained) |

## Error Handling

### Connection Errors
- **Timeout**: C-Gate not responding (check network/firewall)
- **Connection Refused**: C-Gate not running or wrong port
- **Authentication Failed**: Invalid C-Gate credentials

### Command Errors
- **400 Bad Request**: Invalid command syntax
- **401 Unauthorized**: C-Gate security restrictions
- **404 Not Found**: Device/group doesn't exist
- **406 Not Acceptable**: Command not supported by device

### Recovery Strategies
1. **Connection Pool**: Multiple connections provide redundancy
2. **Automatic Reconnection**: Exponential backoff reconnection
3. **Health Monitoring**: Regular keep-alive checks
4. **Queue Management**: Commands queued during disconnections

## Performance Optimization

### Connection Pooling
- **3 Command Connections**: Parallel command execution
- **Round-Robin Load Balancing**: Distributes load evenly
- **Health Monitoring**: Unhealthy connections replaced automatically

### Message Throttling
- **Configurable Interval**: Default 100ms between commands
- **Queue Management**: Commands queued during high load
- **Burst Protection**: Prevents overwhelming C-Gate

### Keep-Alive Strategy
- **Regular Pings**: Maintain connection health
- **Timeout Detection**: Detect failed connections quickly
- **Automatic Recovery**: Replace failed connections

## Troubleshooting

### Common Issues

1. **Commands Not Working**
   - Check C-Gate is running and accessible
   - Verify network/application/group addresses
   - Check command syntax and parameters

2. **Events Not Received**
   - Verify event connection to port 20025
   - Check C-Gate event configuration
   - Ensure network traffic isn't filtered

3. **Slow Response**
   - Check network latency to C-Gate
   - Verify connection pool health
   - Adjust message interval if needed

### Debug Logging
Enable detailed logging with:
```bash
LOG_LEVEL=debug npm start
```

This provides detailed information about:
- Command execution and responses
- Event processing and parsing
- Connection health and status
- MQTT message translation

## References

- [Clipsal C-Bus System Overview](https://www.clipsal.com/Trade/Products/ProductGroup?CategoryGuid=e4ba8c60-11b9-4077-9e97-05bdf81c9ee7)
- [C-Gate Server Manual](https://updates.clipsal.com/ClipsalSoftwareDownload/DL/downloads/OpenC-Bus/OpenC-Bus%20C-Gate%20Server%20Guide_1.15.7.pdf)
- [Home Assistant C-Bus Integration](https://www.home-assistant.io/integrations/cbus/)
