import GLib from 'gi://GLib';
import { formatRate, formatUsage, ratio, usageLevel, valueLevel } from './sampler.js';

export const DISPLAY_MODES = [
    ['percent', 'Percentage'],
    ['value', 'Value'],
    ['size', 'Value/max'],
    ['both', 'Both']
];

const ICONS = {
    'cpu': 'processor-symbolic',
    'memory': 'memory-symbolic',
    'swap': 'swap-symbolic',
    'net-down': 'download-symbolic',
    'net-up': 'upload-symbolic'
};
const DIRECTIONS = {'net-down': 'Downstream', 'net-up': 'Upstream'};
const EXAMPLE_USAGE = {used: 31.2 * 1024 ** 3, total: 32 * 1024 ** 3};
const EXAMPLE_RATE = {used: 123, total: 1000};
const DEFAULT_WARNING = 75;
const DEFAULT_CRITICAL = 90;
const MAX_DECIMALS = 2;
const FALLBACK_LINK_SPEED = 1000;
const NAMES = {cpu: 'CPU', memory: 'RAM', swap: 'Swap'};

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
    const decimals = Number.isInteger(entry.decimals) ? entry.decimals : defaultDecimals(entry.kind);
    return {
        kind: entry.kind,
        display: entry.display ?? 'percent',
        warning: entry.warning ?? DEFAULT_WARNING,
        critical: entry.critical ?? DEFAULT_CRITICAL,
        decimals: Math.min(Math.max(decimals, 0), MAX_DECIMALS)
    };
}

/**
 * Stores the sensors in top-bar order.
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
        decimals: GLib.Variant.new_uint32(sensor.decimals)
    }));
    settings.set_value('sensor-config', new GLib.Variant('aa{sv}', entries));
    settings.reset('sensors');
}

/**
 * Creates a sensor with default thresholds: 75% and 90% of the resource, which for network sensors is the link speed
 * in Mbps, or 1000 Mbps when the link speed is unknown.
 *
 * @param {string} kind - The resource, such as memory or net-down:enp7s0.
 * @param {number} [linkSpeed] - The link speed in Mbps for network sensors, 0 when unknown.
 * @returns {Sensor} - The new sensor.
 */
export function createSensor(kind, linkSpeed = 0) {
    const scale = isNetKind(kind) ? (linkSpeed || FALLBACK_LINK_SPEED) / 100 : 1;
    return {
        kind,
        display: 'percent',
        warning: DEFAULT_WARNING * scale,
        critical: DEFAULT_CRITICAL * scale,
        decimals: defaultDecimals(kind)
    };
}

/**
 * Formats a sensor's reading for the top bar in its display mode.
 *
 * @param {Sensor} sensor - The sensor.
 * @param {Usage} reading - Used and total bytes, or for network sensors the rate and link speed in Mbps.
 * @returns {string} - The label text.
 */
export function formatSensor(sensor, reading) {
    const {decimals} = sensor;
    if (isNetKind(sensor.kind)) return formatRate(reading, sensor.display, decimals);
    return formatUsage(reading, displayModeOf(sensor), decimals);
}

/**
 * Classifies a sensor's reading against its thresholds, which are in Mbps for network sensors and percentages
 * otherwise.
 *
 * @param {Sensor} sensor - The sensor.
 * @param {Usage} reading - Used and total bytes, or for network sensors the rate and link speed in Mbps.
 * @returns {string} - One of normal, warning or critical.
 */
export function sensorLevel(sensor, reading) {
    if (isNetKind(sensor.kind)) return valueLevel(reading.used, sensor.warning, sensor.critical);
    return usageLevel(ratio(reading), sensor.warning, sensor.critical);
}

/**
 * Returns a display mode's name with an example in the resource's unit, such as Value: 123Mbps for a network sensor.
 *
 * @param {string} kind - The resource, such as memory or net-down:enp7s0.
 * @param {string} mode - One of percent, value, size or both.
 * @param {number} [decimals] - Decimal places for the example, the resource's default when omitted.
 * @returns {string} - The label for the display mode.
 */
export function displayModeLabel(kind, mode, decimals = defaultDecimals(kind)) {
    const [, name] = DISPLAY_MODES.find(([value]) => value === mode) ?? DISPLAY_MODES[0];
    const sensor = {kind, display: mode, decimals};
    const example = formatSensor(sensor, isNetKind(kind) ? EXAMPLE_RATE : EXAMPLE_USAGE);
    return `${name}: ${example}`;
}

function defaultDecimals(kind) {
    return isNetKind(kind) ? 0 : 1;
}

/**
 * Returns the display mode a sensor can actually use; CPU has no size, so it is always a percentage.
 *
 * @param {Sensor} sensor - The sensor.
 * @returns {string} - One of percent, value, size or both.
 */
export function displayModeOf(sensor) {
    return hasSize(sensor.kind) ? sensor.display : 'percent';
}

/**
 * Tells whether a resource has a size in bytes, so it can be shown and thresholded in GB.
 *
 * @param {string} kind - The resource, such as cpu or gpu:nvidia-0.
 * @returns {boolean} - True for everything except CPU.
 */
export function hasSize(kind) {
    return kind !== 'cpu';
}

/**
 * Tells whether a resource is a GPU's VRAM.
 *
 * @param {string} kind - The resource, such as cpu or gpu:nvidia-0.
 * @returns {boolean} - True for GPU resources.
 */
export function isGpuKind(kind) {
    return kind.startsWith('gpu:');
}

/**
 * Returns the top-bar icon name for a resource.
 *
 * @param {string} kind - The resource, such as cpu or gpu:nvidia-0.
 * @returns {string} - The icon file name without extension.
 */
export function sensorIcon(kind) {
    return ICONS[kind.split(':')[0]] ?? 'gpu-symbolic';
}

/**
 * Returns a readable name for a resource, using the GPU model name when it is known.
 *
 * @param {string} kind - The resource, such as cpu or gpu:nvidia-0.
 * @param {Map<string, string>} gpuNames - Detected GPU names keyed by resource kind.
 * @returns {string} - The name to show.
 */
export function sensorName(kind, gpuNames) {
    if (NAMES[kind]) return NAMES[kind];
    if (isNetKind(kind)) return `${DIRECTIONS[kind.split(':')[0]]} (${netInterface(kind)})`;
    return `VRAM (${gpuNames.get(kind) ?? kind.slice(4)})`;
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

/**
 * Returns the interface name of a network resource.
 *
 * @param {string} kind - The resource, such as net-down:enp7s0.
 * @returns {string} - The interface name, such as enp7s0.
 */
export function netInterface(kind) {
    return kind.slice(kind.indexOf(':') + 1);
}

/**
 * @typedef {Object} Sensor
 * @property {string} kind - The resource: cpu, memory, swap, gpu:ID, net-down:INTERFACE or net-up:INTERFACE.
 * @property {string} display - One of percent, value, size or both.
 * @property {number} warning - Where the sensor turns orange: a usage percentage, or Mbps for network sensors.
 * @property {number} critical - Where the sensor turns red: a usage percentage, or Mbps for network sensors.
 * @property {number} decimals - Decimal places shown for GB and Mbps values, from 0 to 2.
 */
