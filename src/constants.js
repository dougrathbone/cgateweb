// @ts-check
const packageJson = require('../package.json');

// === C-Bus System ===
const DEFAULT_CBUS_APP_LIGHTING = '56';  // C-Bus application ID for lighting devices
const DEFAULT_CBUS_APP_TEMPERATURE = '25';   // C-Bus Temperature Broadcast application ($19)
const DEFAULT_CBUS_APP_AIRCON = '172';       // C-Bus Air Conditioning application ($AC)
const DEFAULT_CBUS_APP_SECURITY = '208';     // C-Bus Security application ($D0)
const DEFAULT_CBUS_APP_MEASUREMENT = '228';  // C-Bus Measurement application ($E4)
const DEFAULT_CBUS_APP_CLOCK = '223';        // C-Bus Clock and Timekeeping application ($DF)
const DEFAULT_CBUS_APP_ENABLE = '203';       // C-Bus Enable Control application ($CB)
const CGATE_LEVEL_MIN = 0;               // C-Bus minimum brightness level (off)
const CGATE_LEVEL_MAX = 255;             // C-Bus maximum brightness level (full brightness)
const RAMP_STEP = 26; // 10% of 255, made explicit instead of calculation

// Inclusive upper bound for every component that can appear in a C-Bus address
// on a write topic. One table because the bounds are a property of C-Bus, not
// of whichever topic happens to carry them: the same numbers already guard
// CBusCommand and the inbound event path (CBusEvent), and the security and
// measurement topics were the two that had no bound at all.
//
// Network stops at 254 because 255 is reserved. Application and group are a
// single byte each. Device and channel are the Measurement application's two
// address arguments, one byte apiece (docs/Measurement Application.md
// §28.5.1.1) — the spec's "no more than 10 measuring devices per network"
// guidance (§28.5.4) is an engineering recommendation, not an address bound,
// so it deliberately isn't enforced here.
const CBUS_ADDRESS_MAX = Object.freeze({
    network: 254,
    application: 255,
    group: 255,
    device: 255,
    channel: 255
});

// C-Gate Commands
const CGATE_CMD_ON = 'ON';
const CGATE_CMD_OFF = 'OFF';
const CGATE_CMD_RAMP = 'RAMP';
const CGATE_CMD_TERMINATERAMP = 'TERMINATERAMP';  // Stop an in-progress ramp operation
const CGATE_CMD_TRIGGER_EVENT = 'TRIGGER EVENT';  // Trigger Control action selector (C-Gate §4.5.214)
const CGATE_CMD_GET = 'GET';
const CGATE_CMD_TREEXML = 'TREEXML';
// Event-mode opting the command session into level-6 events — needed to
// receive the "762 Network sync ok" async event, which is level 6 and thus
// absent from the default e+s0c0 stream (C-Gate manual §4.5.83; issue #25).
// s0c0 keeps the SCP/CCP streams off the command port (they have their own).
const CGATE_CMD_EVENT_MODE_L6 = 'EVENT e6s0c0';
const CGATE_CMD_LOGIN = 'LOGIN';
const CGATE_PARAM_LEVEL = 'level';

// C-Gate Response Codes (similar to HTTP status codes)
const CGATE_RESPONSE_SERVICE_READY = '201';  // Connection greeting (e.g., "201 Service ready: ... C-Gate Version: v3.3.2 (build 1855)")
const CGATE_RESPONSE_OBJECT_STATUS = '300';  // Device status response (e.g., "300 //PROJECT/254/56/1: level=255")
const CGATE_RESPONSE_TREE_START = '343';     // Start of TREEXML response
const CGATE_RESPONSE_TREE_END = '344';       // End of TREEXML response
const CGATE_RESPONSE_TREE_DATA = '347';      // TREEXML data line
const CGATE_RESPONSE_SYSTEM_EVENT = '742';   // Async object/network event (e.g. "Network created")
const CGATE_RESPONSE_NETWORK_SYNC_OK = '762'; // Async "Network sync ok" event — network finished synchronising
const CGATE_RESPONSE_SESSION_OPENED = '803'; // Async: a command client opened a session
const CGATE_RESPONSE_SESSION_CLOSED = '804'; // Async: a command client closed a session

// === MQTT System ===
const MQTT_TOPIC_PREFIX_CBUS = 'cbus';
const MQTT_TOPIC_PREFIX_READ = `${MQTT_TOPIC_PREFIX_CBUS}/read`;
const MQTT_TOPIC_PREFIX_WRITE = `${MQTT_TOPIC_PREFIX_CBUS}/write`;
const MQTT_TOPIC_SUFFIX_STATE = 'state';
const MQTT_TOPIC_SUFFIX_LEVEL = 'level';
const MQTT_TOPIC_SUFFIX_POSITION = 'position';  // Cover position (0-100%)
const MQTT_TOPIC_SUFFIX_TILT = 'tilt';          // Cover tilt angle (0-100%)
const MQTT_TOPIC_SUFFIX_EVENT = 'event';        // Trigger group event
const MQTT_TOPIC_SUFFIX_ACTION_SELECTOR = 'action_selector'; // Trigger Control action selector (0-255)
// HVAC topic suffixes
const MQTT_TOPIC_SUFFIX_HVAC_CURRENT_TEMP = 'current_temperature'; // Current temperature reading
const MQTT_TOPIC_SUFFIX_HVAC_SETPOINT = 'setpoint';                // Target temperature setpoint
const MQTT_TOPIC_SUFFIX_HVAC_MODE = 'mode';                        // HVAC operating mode
const MQTT_TOPIC_SUFFIX_HVAC_FAN_MODE = 'fan_mode';               // Fan mode (automatic/continuous, Aux Level bit 6)
const MQTT_TOPIC_SUFFIX_HVAC_FAN_SPEED = 'fan_speed';             // Raw fan speed setting (0-63, Aux Level bits 0-5)
const MQTT_TOPIC_SUFFIX_HVAC_ACTION = 'action';                   // Current running action (heating/cooling/fan/idle)
const MQTT_TOPIC_SUFFIX_HVAC_ERROR = 'error';                     // HVAC plant error code (0 = no error, spec §25.6.5)
const MQTT_TOPIC_SUFFIX_HVAC_ERROR_DESCRIPTION = 'error_description'; // Human-readable HVAC plant error
const MQTT_TOPIC_SUFFIX_HVAC_SENSOR_STATUS = 'sensor_status';     // Temp sensor status (spec §25.6.12, 0 = ok)
const MQTT_TOPIC_SUFFIX_HVAC_PROBLEM = 'problem';                 // ON when plant error bit/code set (binary_sensor)
const MQTT_TOPIC_SUFFIX_HVAC_SENSOR_PROBLEM = 'sensor_problem';   // ON when temp sensor degraded/failed (binary_sensor)
const MQTT_TOPIC_SUFFIX_HVAC_CURRENT_HUMIDITY = 'current_humidity';   // Current relative humidity % (spec §25.5.2)
const MQTT_TOPIC_SUFFIX_HVAC_HUMIDITY_SETPOINT = 'humidity_setpoint'; // Target relative humidity %
const MQTT_TOPIC_SUFFIX_HVAC_HUMIDITY_MODE = 'humidity_mode';     // off/humidify/dehumidify/auto (spec §25.6.7)
const MQTT_TOPIC_SUFFIX_HVAC_HUMIDITY_ACTION = 'humidity_action'; // humidifying/dehumidifying/fan/idle (spec §25.6.10)
const MQTT_TOPIC_SUFFIX_HVAC_FAN_SPEED_PCT = 'fan_speed_pct';     // Fan speed % from the Raw Level (spec §25.12.8)
const MQTT_TOPIC_SUFFIX_HVAC_COMFORT_LEVEL = 'comfort_level';     // Evaporative comfort level (spec §25.12.7, default mapping)
const MQTT_TOPIC_SUFFIX_HVAC_DAMPER = 'damper';                   // ON when the damper is open (spec §25.6.6 bit 3)
const MQTT_TOPIC_SUFFIX_HVAC_BUSY = 'busy';                       // ON while the plant reports Busy (spec §25.6.6 bit 5)
const MQTT_TOPIC_SUFFIX_HVAC_EXPANSION = 'expansion';             // ON when the status expansion bit is set (spec §25.6.6 bit 7)
const MQTT_TOPIC_SUFFIX_HVAC_PLANT_TYPE = 'plant_type';           // HVAC plant type code (spec §25.6.4)
const MQTT_TOPIC_SUFFIX_HVAC_PLANT_TYPE_DESCRIPTION = 'plant_type_description'; // Human-readable HVAC plant type
const MQTT_TOPIC_SUFFIX_SOURCE_UNIT = 'source_unit';              // C-Bus unit that last changed the group (#sourceunit)
const MQTT_TOPIC_SUFFIX_ATTRIBUTES = 'attributes';                // JSON attributes (e.g. raw security zone state)
const MQTT_TOPIC_SUFFIX_LOOP_FAULT = 'loop_fault';                // Security zone open/short loop fault (ON/OFF)
const MQTT_TOPIC_SUFFIX_PASSWORD_ENTRY = 'password_entry';        // Security panel password-entry code (1-4)
// Measurement application (app 228/$E4) topic suffixes.
const MQTT_TOPIC_SUFFIX_VALUE = 'value';                          // Decoded measurement value (raw x 10^multiplier)
const MQTT_TOPIC_SUFFIX_UNIT = 'unit';                             // Unit string for the value (e.g. 'W', '°C'), '' if unitless/custom
// Settable temperature range for native C-Bus HVAC thermostats (e.g. 5070TH).
// HA's climate card and our write clamp both use this so users can't request a
// value the thermostat will silently reject.
const HVAC_MIN_TEMP_C = 10;
const HVAC_MAX_TEMP_C = 32;
// HVAC setpoint field f6 is °C × 256 (spec §25.5.1). 0 means no setpoint;
// 50 °C × 256 = 12800 is the decoder plausibility ceiling (not the HA card clamp).
const HVAC_SETPOINT_RAW_MAX = 50 * 256;

// Signed 16-bit range: Measurement channel values and HVAC two-byte fields.
const INT16_MIN = -32768;
const INT16_MAX = 32767;
const UINT16_MAX = 65535;
const INT8_MIN = -128;
const INT8_MAX = 127;

// Security zone numbers are $01-$7F (spec §5.5.1.11).
const SECURITY_ZONE_MIN = 1;
const SECURITY_ZONE_MAX = 127;
const MQTT_TOPIC_STATUS = 'hello/cgateweb';
const MQTT_TOPIC_MANUAL_TRIGGER = `${MQTT_TOPIC_PREFIX_WRITE}/bridge/announce`;

// Default publish options for retained state topics (HA Discovery configs,
// device states, diagnostics). Frozen so callers can't accidentally mutate
// the shared object.
const MQTT_RETAINED_STATE_OPTIONS = Object.freeze({ retain: true, qos: 0 });

// MQTT Payloads
const MQTT_PAYLOAD_STATUS_ONLINE = 'Online';
const MQTT_PAYLOAD_STATUS_OFFLINE = 'Offline';
const MQTT_STATE_ON = 'ON';
const MQTT_STATE_OFF = 'OFF';
const MQTT_COMMAND_INCREASE = 'INCREASE';
const MQTT_COMMAND_DECREASE = 'DECREASE';
const MQTT_COMMAND_STOP = 'STOP';  // Stop cover movement or ramp operation
const MQTT_ERROR_AUTH = 5;

// MQTT Command Types
const MQTT_CMD_TYPE_GETALL = 'getall';
const MQTT_CMD_TYPE_GETTREE = 'gettree';
const MQTT_CMD_TYPE_SWITCH = 'switch';
const MQTT_CMD_TYPE_RAMP = 'ramp';
const MQTT_CMD_TYPE_POSITION = 'position';  // Set cover position (0-100%)
const MQTT_CMD_TYPE_TILT = 'tilt';          // Set cover tilt angle (0-100%)
const MQTT_CMD_TYPE_STOP = 'stop';          // Stop cover movement
const MQTT_CMD_TYPE_TRIGGER = 'trigger';          // Fire a C-Bus trigger group
const MQTT_CMD_TYPE_HVAC_SETPOINT = 'setpoint';  // Set HVAC target temperature
const MQTT_CMD_TYPE_HVAC_MODE = 'hvacmode';      // Set HVAC operating mode
const MQTT_CMD_TYPE_HVAC_FAN_MODE = 'fanmode';   // Set HVAC fan mode (automatic/continuous)
const MQTT_CMD_TYPE_TEMPERATURE = 'temperature';  // Inject Temperature Broadcast (°C)
const MQTT_CMD_TYPE_PLAY = 'play';                // Scene Module PLAY
const MQTT_CMD_TYPE_RECORD = 'record';            // Scene Module RECORD
const MQTT_CMD_TYPE_SET = 'set';                  // Enable Control SET (native 0–255)
const MQTT_CMD_TYPE_LABEL = 'label';              // Enable Control LABEL
const MQTT_CMD_TYPE_REMOVE = 'remove';            // Enable Control REMOVE (deletes the C-Gate group)

// === Home Assistant Discovery ===
const HA_COMPONENT_LIGHT = 'light';
const HA_COMPONENT_COVER = 'cover';
const HA_COMPONENT_SWITCH = 'switch';
const HA_COMPONENT_BUTTON = 'button';
const HA_COMPONENT_CLIMATE = 'climate';
const HA_COMPONENT_SENSOR = 'sensor';
const HA_COMPONENT_BINARY_SENSOR = 'binary_sensor';
const HA_DISCOVERY_SUFFIX = 'config';
// Fallback when ha_discovery_prefix is unset. defaultSettings and ConfigLoader
// both supply it, so this only matters for directly-constructed collaborators.
const HA_DISCOVERY_PREFIX_DEFAULT = 'homeassistant';

// HA Device Classes
const HA_DEVICE_CLASS_SHUTTER = 'shutter';
const HA_DEVICE_CLASS_OUTLET = 'outlet';

// HA Device Info
const HA_DEVICE_VIA = 'cgateweb_bridge';
const HA_DEVICE_MANUFACTURER = 'Clipsal C-Bus via cgateweb';
const HA_MODEL_LIGHTING = 'Lighting Group';
const HA_MODEL_COVER = 'Enable Control Group (Cover)';
const HA_MODEL_SWITCH = 'Enable Control Group (Switch)';
const HA_MODEL_RELAY = 'Enable Control Group (Relay)';
const HA_MODEL_PIR = 'PIR Motion Sensor';
const HA_MODEL_TRIGGER = 'Trigger Group';
const HA_MODEL_HVAC = 'HVAC Zone (Air Conditioning)';
const HA_COMPONENT_EVENT = 'event';
const HA_COMPONENT_SCENE = 'scene';
const HA_COMPONENT_NUMBER = 'number';
const HA_COMPONENT_ALARM_PANEL = 'alarm_control_panel';

// HA Discovery health states surfaced as the per-network "Discovery" sensor.
const DISCOVERY_STATE_DISCOVERING = 'discovering';
const DISCOVERY_STATE_OK = 'ok';
const DISCOVERY_STATE_PAUSED = 'paused';

const MQTT_TOPIC_SUFFIX_DISCOVERY_STATUS = 'discovery_status';

// HA Origin Info
const HA_ORIGIN_NAME = 'cgateweb';
const HA_ORIGIN_SW_VERSION = packageJson.version;
const HA_ORIGIN_SUPPORT_URL = 'https://github.com/dougrathbone/cgateweb';

// HA Discovery entity ID helpers
function entityIdFields(component, objectId) {
    return { default_entity_id: `${component}.${objectId}`, object_id: objectId };
}

// === File Paths ===
// Default label-file path for Home Assistant add-on installs — the mapped HA
// config directory is read-write and persists across updates.
//
// Supervisor deprecated the `config` map option in favour of
// `homeassistant_config`, which mounts the same host directory at
// /homeassistant instead of /config (#44). Both paths therefore refer to the
// same file on disk; only the mount point moved. LEGACY is kept so an install
// that already has labels under /config — or an explicit cbus_label_file
// pointing there — keeps working after the add-on updates.
const DEFAULT_ADDON_LABEL_FILE = '/homeassistant/cgateweb-labels.json';
const LEGACY_ADDON_LABEL_FILE = '/config/cgateweb-labels.json';
const DEFAULT_ADDON_DATA_LABEL_FILE = '/data/labels.json';

// === System ===
const NEWLINE = '\n';

// === Parsing Patterns ===
const EVENT_REGEX = /^(\w+)\s+(\w+)\s+(?:(?:\/\/\w+\/)?(\d+\/\d+\/\d+))(?:\s+(\d+))?/;
// Address segments are digits-only (max 3) so malformed values like "254abc"
// are rejected at parse time instead of being silently truncated by parseInt.
// Empty segments stay allowed for getall/gettree forms (e.g. cbus/write/254///gettree);
// CBusCommand range-checks the numeric values (network 0-254, app/group 0-255).
const COMMAND_TOPIC_REGEX = /^cbus\/write\/(\d{0,3})\/(\d{0,3})\/(\d{0,3})\/(\w+)$/;
// Security panel arm/disarm command topic. The panel has no numeric group
// address, so this can't parse as a CBusCommand and is routed directly.
const SECURITY_ARM_TOPIC_REGEX = /^cbus\/write\/(\d{1,3})\/(\d{1,3})\/panel\/arm$/;
// Security panel zone-bypass button topic (the virtual '#' keypad key used to
// bypass open zones during arming, issue #42).
const SECURITY_BYPASS_TOPIC_REGEX = /^cbus\/write\/(\d{1,3})\/(\d{1,3})\/panel\/bypass$/;
// Measurement application (app 228/$E4) data-injection command topic. The
// address is 4 segments (network/application/device/channel), so — like the
// security arm topic — this can't parse as a CBusCommand and is routed
// directly. Payload is "value,multiplier,units" (confirmed working format
// via live end-to-end testing against real C-Gate).
const MEASUREMENT_DATA_TOPIC_REGEX = /^cbus\/write\/(\d{1,3})\/(\d{1,3})\/(\d{1,3})\/(\d{1,3})\/data$/;
// System clock SET. No network segment: one publish sets the C-Bus clock,
// and C-Gate still needs net/223 on the command itself.
const CLOCK_SET_TOPIC_REGEX = /^cbus\/write\/clock\/(date|time)$/;
// Event-port line announcing a network finished syncing ("762 //PROJECT/254
// Network sync ok"). The leading C-Gate timestamp is optional so the pattern
// also matches lines already stripped of it. Captures the network id.
const CGATE_EVENT_NETWORK_SYNC_REGEX = /^(?:\d{8}-\d{6}(?:\.\d+)?\s+)?762\s+\/\/[^/]+\/(\d+)\b/;

// Export all constants - maintain compatibility with destructuring imports
module.exports = {
    // C-Bus System
    DEFAULT_CBUS_APP_LIGHTING,
    DEFAULT_CBUS_APP_TEMPERATURE,
    DEFAULT_CBUS_APP_AIRCON,
    DEFAULT_CBUS_APP_SECURITY,
    DEFAULT_CBUS_APP_MEASUREMENT,
    DEFAULT_CBUS_APP_CLOCK,
    DEFAULT_CBUS_APP_ENABLE,
    CGATE_LEVEL_MIN,
    CGATE_LEVEL_MAX,
    RAMP_STEP,
    CBUS_ADDRESS_MAX,

    // C-Gate Commands
    CGATE_CMD_ON,
    CGATE_CMD_OFF,
    CGATE_CMD_RAMP,
    CGATE_CMD_TERMINATERAMP,
    CGATE_CMD_TRIGGER_EVENT,
    CGATE_CMD_GET,
    CGATE_CMD_TREEXML,
    CGATE_CMD_EVENT_MODE_L6,
    CGATE_CMD_LOGIN,
    CGATE_PARAM_LEVEL,
    
    // C-Gate Response Codes
    CGATE_RESPONSE_SERVICE_READY,
    CGATE_RESPONSE_OBJECT_STATUS,
    CGATE_RESPONSE_TREE_START,
    CGATE_RESPONSE_TREE_END,
    CGATE_RESPONSE_TREE_DATA,
    CGATE_RESPONSE_SYSTEM_EVENT,
    CGATE_RESPONSE_NETWORK_SYNC_OK,
    CGATE_RESPONSE_SESSION_OPENED,
    CGATE_RESPONSE_SESSION_CLOSED,
    
    // MQTT System
    MQTT_TOPIC_PREFIX_CBUS,
    MQTT_TOPIC_PREFIX_READ,
    MQTT_TOPIC_PREFIX_WRITE,
    MQTT_TOPIC_SUFFIX_STATE,
    MQTT_TOPIC_SUFFIX_LEVEL,
    MQTT_TOPIC_SUFFIX_POSITION,
    MQTT_TOPIC_SUFFIX_TILT,
    MQTT_TOPIC_SUFFIX_EVENT,
    MQTT_TOPIC_SUFFIX_ACTION_SELECTOR,
    MQTT_TOPIC_SUFFIX_DISCOVERY_STATUS,
    MQTT_TOPIC_SUFFIX_HVAC_CURRENT_TEMP,
    MQTT_TOPIC_SUFFIX_HVAC_SETPOINT,
    MQTT_TOPIC_SUFFIX_HVAC_MODE,
    MQTT_TOPIC_SUFFIX_HVAC_FAN_MODE,
    MQTT_TOPIC_SUFFIX_HVAC_FAN_SPEED,
    MQTT_TOPIC_SUFFIX_HVAC_ACTION,
    MQTT_TOPIC_SUFFIX_HVAC_ERROR,
    MQTT_TOPIC_SUFFIX_HVAC_ERROR_DESCRIPTION,
    MQTT_TOPIC_SUFFIX_HVAC_SENSOR_STATUS,
    MQTT_TOPIC_SUFFIX_HVAC_PROBLEM,
    MQTT_TOPIC_SUFFIX_HVAC_SENSOR_PROBLEM,
    MQTT_TOPIC_SUFFIX_HVAC_CURRENT_HUMIDITY,
    MQTT_TOPIC_SUFFIX_HVAC_HUMIDITY_SETPOINT,
    MQTT_TOPIC_SUFFIX_HVAC_HUMIDITY_MODE,
    MQTT_TOPIC_SUFFIX_HVAC_HUMIDITY_ACTION,
    MQTT_TOPIC_SUFFIX_HVAC_FAN_SPEED_PCT,
    MQTT_TOPIC_SUFFIX_HVAC_COMFORT_LEVEL,
    MQTT_TOPIC_SUFFIX_HVAC_DAMPER,
    MQTT_TOPIC_SUFFIX_HVAC_BUSY,
    MQTT_TOPIC_SUFFIX_HVAC_EXPANSION,
    MQTT_TOPIC_SUFFIX_HVAC_PLANT_TYPE,
    MQTT_TOPIC_SUFFIX_HVAC_PLANT_TYPE_DESCRIPTION,
    MQTT_TOPIC_SUFFIX_SOURCE_UNIT,
    MQTT_TOPIC_SUFFIX_ATTRIBUTES,
    MQTT_TOPIC_SUFFIX_LOOP_FAULT,
    MQTT_TOPIC_SUFFIX_PASSWORD_ENTRY,
    MQTT_TOPIC_SUFFIX_VALUE,
    MQTT_TOPIC_SUFFIX_UNIT,
    HVAC_MIN_TEMP_C,
    HVAC_MAX_TEMP_C,
    HVAC_SETPOINT_RAW_MAX,
    INT16_MIN,
    INT16_MAX,
    UINT16_MAX,
    INT8_MIN,
    INT8_MAX,
    SECURITY_ZONE_MIN,
    SECURITY_ZONE_MAX,
    MQTT_TOPIC_STATUS,
    MQTT_TOPIC_MANUAL_TRIGGER,
    MQTT_RETAINED_STATE_OPTIONS,
    MQTT_PAYLOAD_STATUS_ONLINE,
    MQTT_PAYLOAD_STATUS_OFFLINE,
    MQTT_STATE_ON,
    MQTT_STATE_OFF,
    MQTT_COMMAND_INCREASE,
    MQTT_COMMAND_DECREASE,
    MQTT_COMMAND_STOP,
    MQTT_ERROR_AUTH,
    MQTT_CMD_TYPE_GETALL,
    MQTT_CMD_TYPE_GETTREE,
    MQTT_CMD_TYPE_SWITCH,
    MQTT_CMD_TYPE_RAMP,
    MQTT_CMD_TYPE_POSITION,
    MQTT_CMD_TYPE_TILT,
    MQTT_CMD_TYPE_STOP,
    MQTT_CMD_TYPE_TRIGGER,
    MQTT_CMD_TYPE_HVAC_SETPOINT,
    MQTT_CMD_TYPE_HVAC_MODE,
    MQTT_CMD_TYPE_HVAC_FAN_MODE,
    MQTT_CMD_TYPE_TEMPERATURE,
    MQTT_CMD_TYPE_PLAY,
    MQTT_CMD_TYPE_RECORD,
    MQTT_CMD_TYPE_SET,
    MQTT_CMD_TYPE_LABEL,
    MQTT_CMD_TYPE_REMOVE,
    
    // Home Assistant Discovery
    HA_COMPONENT_LIGHT,
    HA_COMPONENT_COVER,
    HA_COMPONENT_SWITCH,
    HA_COMPONENT_BUTTON,
    HA_COMPONENT_CLIMATE,
    HA_COMPONENT_SENSOR,
    HA_COMPONENT_BINARY_SENSOR,
    HA_DISCOVERY_SUFFIX,
    HA_DISCOVERY_PREFIX_DEFAULT,
    HA_DEVICE_CLASS_SHUTTER,
    HA_DEVICE_CLASS_OUTLET,
    HA_DEVICE_VIA,
    HA_DEVICE_MANUFACTURER,
    HA_MODEL_LIGHTING,
    HA_MODEL_COVER,
    HA_MODEL_SWITCH,
    HA_MODEL_RELAY,
    HA_MODEL_PIR,
    HA_MODEL_TRIGGER,
    HA_MODEL_HVAC,
    HA_COMPONENT_EVENT,
    HA_COMPONENT_SCENE,
    HA_COMPONENT_NUMBER,
    HA_COMPONENT_ALARM_PANEL,
    DISCOVERY_STATE_DISCOVERING,
    DISCOVERY_STATE_OK,
    DISCOVERY_STATE_PAUSED,
    HA_ORIGIN_NAME,
    HA_ORIGIN_SW_VERSION,
    HA_ORIGIN_SUPPORT_URL,
    entityIdFields,

    // File Paths
    DEFAULT_ADDON_LABEL_FILE,
    LEGACY_ADDON_LABEL_FILE,
    DEFAULT_ADDON_DATA_LABEL_FILE,

    // System
    NEWLINE,
    EVENT_REGEX,
    COMMAND_TOPIC_REGEX,
    SECURITY_ARM_TOPIC_REGEX,
    SECURITY_BYPASS_TOPIC_REGEX,
    MEASUREMENT_DATA_TOPIC_REGEX,
    CLOCK_SET_TOPIC_REGEX,
    CGATE_EVENT_NETWORK_SYNC_REGEX
};