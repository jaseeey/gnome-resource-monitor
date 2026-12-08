import GLib from 'gi://GLib';

export const DISPLAY_MODES = [
    ['percent', 'Percentage'],
    ['size', 'Used/total (31.2/32GB)'],
    ['both', 'Both (95% (31.2/32GB))']
];
export const DEFAULT_WARNING = 75;
export const DEFAULT_CRITICAL = 90;

const ICONS = {cpu: 'processor-symbolic', memory: 'memory-symbolic', swap: 'swap-symbolic'};
const NAMES = {cpu: 'CPU', memory: 'RAM', swap: 'Swap'};

/**
 * Reads the configured sensors in top-bar order.
 *
 * @param {Gio.Settings} settings - The extension settings.
 * @returns {Sensor[]} - The configured sensors.
 */
export function loadSensors(settings) {
    return settings.get_value('sensors').recursiveUnpack()
        .map(([kind, display, warning, critical]) => ({kind, display, warning, critical}));
}

/**
 * Stores the sensors in top-bar order.
 *
 * @param {Gio.Settings} settings - The extension settings.
 * @param {Sensor[]} sensors - The sensors to store.
 */
export function saveSensors(settings, sensors) {
    const entries = sensors.map(({kind, display, warning, critical}) => [kind, display, warning, critical]);
    settings.set_value('sensors', new GLib.Variant('a(ssdd)', entries));
}

/**
 * Returns the display mode a sensor can actually use; CPU has no size, so it is always a percentage.
 *
 * @param {Sensor} sensor - The sensor.
 * @returns {string} - One of percent, size or both.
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
    return ICONS[kind] ?? 'gpu-symbolic';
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
    return `${gpuNames.get(kind) ?? kind.slice(4)} VRAM`;
}

/**
 * @typedef {Object} Sensor
 * @property {string} kind - The resource: cpu, memory, swap or gpu:ID.
 * @property {string} display - One of percent, size or both.
 * @property {number} warning - Usage percentage at which the sensor turns orange.
 * @property {number} critical - Usage percentage at which the sensor turns red.
 */
