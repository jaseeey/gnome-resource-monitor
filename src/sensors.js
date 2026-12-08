import GLib from 'gi://GLib';
import {
    FIXED_RATE_UNITS,
    formatRate,
    formatTemperature,
    formatUsage,
    GIB,
    listMounts,
    partitionsOfDevice,
    ratio,
    valueLevel
} from './sampler.js';

export const DISPLAY_MODES = [
    ['percent', 'Percentage'],
    ['value', 'Value'],
    ['size', 'Value/max'],
    ['both', 'Both']
];

export const RATE_UNITS = [
    ['bits', 'Automatic bits (Kbps to Gbps)'],
    ['bytes', 'Automatic bytes (KB/s to GB/s)'],
    ...Object.keys(FIXED_RATE_UNITS).map(unit => [unit, unit])
];

const FAMILIES = {
    'cpu': 'percent',
    'gpu-load': 'percent',
    'memory': 'size',
    'swap': 'size',
    'gpu': 'size',
    'disk': 'size',
    'net-down': 'rate',
    'net-up': 'rate',
    'disk-read': 'rate',
    'disk-write': 'rate',
    'cpu-temp': 'temperature',
    'gpu-temp': 'temperature'
};
const ICONS = {
    'cpu': 'processor-symbolic',
    'memory': 'memory-symbolic',
    'swap': 'swap-symbolic',
    'net-down': 'download-symbolic',
    'net-up': 'upload-symbolic',
    'cpu-temp': 'temperature-symbolic',
    'gpu-temp': 'temperature-symbolic',
    'gpu-load': 'gauge-symbolic',
    'disk': 'drive-symbolic',
    'disk-read': 'drive-read-symbolic',
    'disk-write': 'drive-write-symbolic'
};
const NAMES = {'cpu': 'CPU', 'memory': 'RAM', 'swap': 'Swap', 'cpu-temp': 'CPU temperature'};
const LABELS = {
    'gpu': 'VRAM',
    'gpu-load': 'GPU load',
    'gpu-temp': 'GPU temperature',
    'disk': 'Disk',
    'disk-read': 'Disk read',
    'disk-write': 'Disk write',
    'net-down': 'Downstream',
    'net-up': 'Upstream'
};
const EXAMPLE_MEMORY = {used: 31.2 * GIB, total: 32 * GIB};
const EXAMPLE_DISK = {used: 412e9, total: 1e12};
const EXAMPLE_RATE = {used: 123, total: 1000};
const EXAMPLE_DISK_RATE = {used: 123, total: 0};
const EXAMPLE_TEMPERATURE = {used: 62, total: 0};
const DEFAULT_THRESHOLDS = {percent: [75, 90], size: [75, 90], rate: [75, 90], temperature: [80, 95]};
const LEVELS = ['normal', 'warning', 'critical'];
export const MAX_DECIMALS = 2;
const FALLBACK_RATE_MAXIMUM = 1000;
const NET_BITS_PER_UNIT = 1e6;
const DISK_BITS_PER_UNIT = 8e6;

/**
 * Reads the configured sensors in top-bar order, carrying over sensors saved in the earlier format until they are next
 * saved.
 *
 * @param {Gio.Settings} settings - The extension settings.
 * @returns {Sensor[]} - The configured sensors.
 */
export function loadSensors(settings) {
    const isLegacy = settings.get_user_value('sensor-config') === null && settings.get_user_value('sensors') !== null;
    const entries = isLegacy
        ? settings.get_value('sensors').recursiveUnpack()
            .map(([kind, display, warning, critical]) => ({kind, display, warning, critical}))
        : settings.get_value('sensor-config').recursiveUnpack();
    return entries.filter(entry => typeof entry.kind === 'string').map(normalizeSensor);
}

function normalizeSensor(entry) {
    const defaults = createSensor(entry.kind);
    const decimals = Number.isInteger(entry.decimals) ? entry.decimals : defaults.decimals;
    return {
        kind: entry.kind,
        display: entry.display ?? defaults.display,
        warning: entry.warning ?? defaults.warning,
        critical: entry.critical ?? defaults.critical,
        decimals: Math.min(Math.max(decimals, 0), MAX_DECIMALS),
        unit: RATE_UNITS.some(([unit]) => unit === entry.unit) ? entry.unit : defaults.unit,
        label: typeof entry.label === 'string' ? entry.label.trim() : ''
    };
}

/**
 * Creates a sensor with default thresholds: 80 and 95 degrees for temperatures, and otherwise 75% and 90% of the
 * resource, which for rate sensors is the maximum rate (the link speed for network sensors), or 1000 when it is unknown.
 *
 * @param {string} kind - The resource, such as memory or net-down:enp7s0.
 * @param {number} [maximum] - The maximum rate of a rate sensor in its stored unit, 0 when unknown.
 * @returns {Sensor} - The new sensor.
 */
export function createSensor(kind, maximum = 0) {
    const [warning, critical] = DEFAULT_THRESHOLDS[sensorFamily(kind)];
    const scale = sensorFamily(kind) === 'rate' ? (maximum || FALLBACK_RATE_MAXIMUM) / 100 : 1;
    return {
        kind,
        display: 'percent',
        warning: warning * scale,
        critical: critical * scale,
        decimals: defaultDecimals(kind),
        unit: defaultUnit(kind),
        label: ''
    };
}

/**
 * Stores the sensors in top-bar order and clears the earlier format, so it is only ever carried over once.
 *
 * @param {Gio.Settings} settings - The extension settings.
 * @param {Sensor[]} sensors - The sensors to store.
 */
export function saveSensors(settings, sensors) {
    const entries = sensors.map(sensor => ({
        kind: GLib.Variant.new_string(sensor.kind),
        display: GLib.Variant.new_string(sensor.display),
        warning: GLib.Variant.new_double(sensor.warning),
        critical: GLib.Variant.new_double(sensor.critical),
        decimals: GLib.Variant.new_uint32(sensor.decimals),
        unit: GLib.Variant.new_string(sensor.unit),
        label: GLib.Variant.new_string(sensor.label)
    }));
    settings.set_value('sensor-config', new GLib.Variant('aa{sv}', entries));
    settings.reset('sensors');
}

/**
 * Formats a sensor's reading for the top bar, after its label in square brackets when it has one, such as [Work] 54%.
 *
 * @param {Sensor} sensor - The sensor.
 * @param {import('./sampler.js').Usage} reading - The reading.
 * @returns {string} - The label text.
 */
export function formatTopBar(sensor, reading) {
    const value = formatSensor(sensor, reading);
    return sensor.label ? `[${sensor.label}] ${value}` : value;
}

/**
 * Classifies a sensor's reading against its thresholds. A sensor only drops back from a level once its value falls
 * below that level's threshold by the switch-back margin, so a value hovering at a threshold does not flicker.
 *
 * @param {Sensor} sensor - The sensor.
 * @param {import('./sampler.js').Usage} reading - The reading.
 * @param {string} [previous] - The level shown before this reading: normal, warning or critical.
 * @param {number} [margin] - The switch-back margin as a percentage of the threshold.
 * @returns {string} - One of normal, warning or critical.
 */
export function sensorLevel(sensor, reading, previous = 'normal', margin = 0) {
    const value = thresholdValue(sensor, reading);
    const level = valueLevel(value, sensor.warning, sensor.critical);
    if (LEVELS.indexOf(level) >= LEVELS.indexOf(previous)) return level;
    const factor = 1 - margin / 100;
    if (previous === 'critical' && value >= sensor.critical * factor) return 'critical';
    return value >= sensor.warning * factor ? 'warning' : level;
}

function thresholdValue(sensor, reading) {
    const family = sensorFamily(sensor.kind);
    return family === 'rate' || family === 'temperature' ? reading.used : ratio(reading) * 100;
}

/**
 * Returns a display mode's name with an example in the resource's unit, such as Value: 123Mbps for a network sensor.
 *
 * @param {string} kind - The resource, such as memory or net-down:enp7s0.
 * @param {string} mode - One of percent, value, size or both.
 * @param {number} [decimals] - Decimal places for the example, the resource's default when omitted.
 * @param {string} [unit] - Bits or bytes for rate examples, the resource's default when omitted.
 * @returns {string} - The label for the display mode.
 */
export function displayModeLabel(kind, mode, decimals = defaultDecimals(kind), unit = defaultUnit(kind)) {
    const [, name] = DISPLAY_MODES.find(([value]) => value === mode) ?? DISPLAY_MODES[0];
    const sensor = {kind, display: mode, decimals, unit};
    return `${name}: ${formatSensor(sensor, exampleReading(kind))}`;
}

function exampleReading(kind) {
    const family = sensorFamily(kind);
    if (family === 'temperature') return EXAMPLE_TEMPERATURE;
    if (family === 'rate') return isNetKind(kind) ? EXAMPLE_RATE : EXAMPLE_DISK_RATE;
    return isBinarySize(kind) ? EXAMPLE_MEMORY : EXAMPLE_DISK;
}

/**
 * Formats a sensor's reading in its display mode.
 *
 * @param {Sensor} sensor - The sensor.
 * @param {import('./sampler.js').Usage} reading - The reading.
 * @returns {string} - The label text.
 */
export function formatSensor(sensor, reading) {
    const {kind, decimals} = sensor;
    const family = sensorFamily(kind);
    if (family === 'temperature') return formatTemperature(reading.used, decimals);
    if (family === 'rate') {
        const bits = isNetKind(kind) ? NET_BITS_PER_UNIT : DISK_BITS_PER_UNIT;
        return formatRate({used: reading.used * bits, total: reading.total * bits}, sensor.display, decimals, sensor.unit);
    }
    return formatUsage(reading, displayModeOf(sensor), decimals, isBinarySize(kind));
}

/**
 * Returns the display mode a sensor can actually use: percentages for CPU and GPU load, the value for temperatures and
 * disk rates, and the chosen mode otherwise.
 *
 * @param {Sensor} sensor - The sensor.
 * @returns {string} - One of percent, value, size or both.
 */
export function displayModeOf(sensor) {
    if (sensorFamily(sensor.kind) === 'percent') return 'percent';
    return hasDisplayModes(sensor.kind) ? sensor.display : 'value';
}

/**
 * Tells whether a resource can be shown in more than one way, which needs a size or a known maximum rate.
 *
 * @param {string} kind - The resource, such as memory or disk-read:sda.
 * @returns {boolean} - True for sizes and network rates.
 */
export function hasDisplayModes(kind) {
    return sensorFamily(kind) === 'size' || isNetKind(kind);
}

/**
 * Tells whether a size resource is measured in binary GiB, as memory is, rather than decimal GB, as drives are.
 *
 * @param {string} kind - The resource, such as memory, gpu:nvidia-0 or disk:/.
 * @returns {boolean} - True for RAM, swap and VRAM.
 */
export function isBinarySize(kind) {
    return kindType(kind) !== 'disk';
}

function defaultDecimals(kind) {
    return sensorFamily(kind) === 'size' ? 1 : 0;
}

function defaultUnit(kind) {
    return kindType(kind).startsWith('disk-') ? 'bytes' : 'bits';
}

/**
 * Tells whether a resource's values have decimal places to choose, which every resource but a percentage does.
 *
 * @param {string} kind - The resource, such as cpu or cpu-temp.
 * @returns {boolean} - True for sizes, rates and temperatures.
 */
export function hasDecimals(kind) {
    return sensorFamily(kind) !== 'percent';
}

/**
 * Returns the unit a rate sensor's thresholds are shown in, which is its fixed unit, or Mbps or MB/s when it scales
 * automatically, with the factor that converts the stored thresholds (Mbps for networks, MB/s for disks) into it.
 *
 * @param {Sensor} sensor - The rate sensor.
 * @returns {Array} - The unit, such as Gbps, and the factor from the stored unit to it.
 */
export function thresholdUnit(sensor) {
    const automatic = sensor.unit === 'bytes' ? 'MB/s' : 'Mbps';
    const unit = FIXED_RATE_UNITS[sensor.unit] ? sensor.unit : automatic;
    const storedBits = isNetKind(sensor.kind) ? NET_BITS_PER_UNIT : DISK_BITS_PER_UNIT;
    return [unit, storedBits / FIXED_RATE_UNITS[unit]];
}

/**
 * Returns the top-bar icon name for a resource.
 *
 * @param {string} kind - The resource, such as cpu or gpu:nvidia-0.
 * @returns {string} - The icon file name without extension.
 */
export function sensorIcon(kind) {
    return ICONS[kindType(kind)] ?? 'gpu-symbolic';
}

/**
 * Returns a readable name for a resource, using the GPU model and the partition a drive is stored on where they are
 * known, such as Disk (/home on sda1), so several disks can be told apart.
 *
 * @param {string} kind - The resource, such as cpu or gpu:nvidia-0.
 * @param {Map<string, string>} names - GPU models keyed by gpu:ID, and partitions from storageNames keyed by disk:MOUNT.
 * @returns {string} - The name to show.
 */
export function sensorName(kind, names) {
    if (NAMES[kind]) return NAMES[kind];
    const target = kindTarget(kind);
    const label = LABELS[kindType(kind)] ?? 'VRAM';
    if (isGpuKind(kind)) return `${label} (${names.get(`gpu:${target}`) ?? target})`;
    if (names.has(kind)) return `${label} (${target} on ${names.get(kind)})`;
    return `${label} (${target})`;
}

/**
 * Returns what a resource measures after its type: the interface, disk, mount point or GPU identifier.
 *
 * @param {string} kind - The resource, such as net-down:enp7s0 or disk:/home.
 * @returns {string} - The target, such as enp7s0 or /home.
 */
export function kindTarget(kind) {
    return kind.slice(kind.indexOf(':') + 1);
}

/**
 * Tells whether a resource is read from the GPUs: VRAM, GPU load or GPU temperature.
 *
 * @param {string} kind - The resource, such as gpu:nvidia-0 or gpu-temp:nvidia-0.
 * @returns {boolean} - True for GPU resources.
 */
export function isGpuKind(kind) {
    return ['gpu', 'gpu-load', 'gpu-temp'].includes(kindType(kind));
}

/**
 * Describes each mounted filesystem by the partitions it is stored on, looking through LUKS and LVM volumes.
 *
 * @returns {Map<string, string>} - Partition names keyed by disk:MOUNT kind, such as sda1 for disk:/home.
 */
export function storageNames() {
    const names = new Map();
    for (const {device, mount} of listMounts()) {
        const partitions = partitionsOfDevice(device);
        if (partitions.length > 0) {
            names.set(`disk:${mount}`, partitions.join(' and '));
        }
    }
    return names;
}

/**
 * Returns the family of a resource, which decides how it is read, shown and thresholded.
 *
 * @param {string} kind - The resource, such as cpu or disk:/home.
 * @returns {string} - One of percent, size, rate or temperature.
 */
export function sensorFamily(kind) {
    return FAMILIES[kindType(kind)] ?? 'size';
}

/**
 * Tells whether a resource is a network interface's download or upload rate.
 *
 * @param {string} kind - The resource, such as net-down:enp7s0.
 * @returns {boolean} - True for network resources.
 */
export function isNetKind(kind) {
    return kind.startsWith('net-');
}

function kindType(kind) {
    return kind.split(':')[0];
}

/**
 * @typedef {Object} Sensor
 * @property {string} kind - The resource: cpu, memory, swap, cpu-temp, gpu:ID, gpu-load:ID, gpu-temp:ID, disk:MOUNT,
 *     disk-read:DISK, disk-write:DISK, net-down:INTERFACE or net-up:INTERFACE.
 * @property {string} display - One of percent, value, size or both.
 * @property {number} warning - Where the sensor turns orange: a percentage, degrees Celsius, or the stored rate unit.
 * @property {number} critical - Where the sensor turns red: a percentage, degrees Celsius, or the stored rate unit.
 * @property {number} decimals - Decimal places shown for sizes, rates and temperatures, from 0 to 2.
 * @property {string} unit - How a rate sensor shows its rate: bits or bytes scaled automatically, or a fixed unit such as Mbps.
 * @property {string} label - A short name shown in square brackets before the value in the top bar, or empty for none.
 */
