import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {
    cpuUsage,
    formatRate,
    formatUsage,
    listNetworkInterfaces,
    netRates,
    parseCpuTimes,
    parseMeminfo,
    parseNetDev,
    parseNvidiaCsv,
    ratio,
    readAmdGpus,
    readCpuTimes,
    readMemory,
    readNetCounters,
    usageLevel,
    valueLevel
} from '../src/sampler.js';
import {
    createSensor,
    displayModeLabel,
    displayModeOf,
    formatSensor,
    hasSize,
    isGpuKind,
    isNetKind,
    loadSensors,
    netInterface,
    saveSensors,
    sensorIcon,
    sensorLevel,
    sensorName
} from '../src/sensors.js';

const GIB = 1024 ** 3;
let failures = 0;

function check(name, actual, expected) {
    const isEqual = JSON.stringify(actual) === JSON.stringify(expected);
    if (!isEqual) {
        failures++;
    }
    const detail = isEqual ? '' : `: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`;
    print(`${isEqual ? 'ok  ' : 'FAIL'} ${name}${detail}`);
}

check('parseCpuTimes drops guest counters', parseCpuTimes('cpu  10 0 10 70 10 0 0 0 5 5\ncpu0 1 1 1 1\n'),
    [10, 0, 10, 70, 10, 0, 0, 0]);
check('cpuUsage is 0 without a previous sample', cpuUsage(null, [1, 0, 1, 1]), 0);
check('cpuUsage counts iowait as idle', cpuUsage([0, 0, 0, 0, 0, 0, 0, 0], [30, 0, 20, 40, 10, 0, 0, 0]), 0.5);
check('cpuUsage handles no elapsed time', cpuUsage([1, 1, 1, 1], [1, 1, 1, 1]), 0);
check('parseMeminfo uses MemAvailable',
    parseMeminfo('MemTotal: 1000 kB\nMemFree: 100 kB\nMemAvailable: 400 kB\nSwapTotal: 200 kB\nSwapFree: 150 kB\n'), {
    memory: {used: 600 * 1024, total: 1000 * 1024},
    swap: {used: 50 * 1024, total: 200 * 1024}
});
check('parseMeminfo with no swap',
    parseMeminfo('MemTotal: 10 kB\nMemAvailable: 5 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n').swap, {used: 0, total: 0});
check('parseNvidiaCsv reads several GPUs and commas in names',
    parseNvidiaCsv('0, NVIDIA GeForce RTX 5090, 1024, 32768\n1, Odd, Name, 0, 2048\n\n'), [
    {id: 'nvidia-0', name: 'NVIDIA GeForce RTX 5090', used: GIB, total: 32 * GIB},
    {id: 'nvidia-1', name: 'Odd, Name', used: 0, total: 2 * GIB}
]);
check('parseNvidiaCsv skips unsupported rows', parseNvidiaCsv('0, GPU, [N/A], [N/A]\n'), []);
check('formatUsage percent', formatUsage({used: GIB, total: 4 * GIB}, 'percent'), '25%');
check('formatUsage value', formatUsage({used: 1.5 * GIB, total: 4 * GIB}, 'value'), '1.5GB');
check('formatRate value', formatRate({used: 123.4, total: 1000}, 'value'), '123Mbps');
check('formatUsage honours decimal places', formatUsage({used: 31.237 * GIB, total: 32 * GIB}, 'both', 2), '98% (31.24/32GB)');
check('formatUsage with no decimal places', formatUsage({used: 31.6 * GIB, total: 32 * GIB}, 'value', 0), '32GB');
check('formatUsage size', formatUsage({used: 1.5 * GIB, total: 4 * GIB}, 'size'), '1.5/4GB');
check('formatUsage both', formatUsage({used: GIB, total: 4 * GIB}, 'both'), '25% (1/4GB)');
check('formatUsage keeps one decimal', formatUsage({used: 31.24 * GIB, total: 32 * GIB}, 'both'), '98% (31.2/32GB)');
check('ratio of an empty total is 0', ratio({used: 0, total: 0}), 0);
check('usageLevel normal', usageLevel(0.5, 75, 90), 'normal');
check('usageLevel warning at threshold', usageLevel(0.75, 75, 90), 'warning');
check('usageLevel critical at threshold', usageLevel(0.9, 75, 90), 'critical');
check('usageLevel critical wins when below warning', usageLevel(0.6, 75, 50), 'critical');
check('readCpuTimes reads 8 live counters', readCpuTimes().length, 8);
check('readMemory reads a live total', readMemory().memory.total > 0, true);
check('readAmdGpus scans live sysfs without throwing', Array.isArray(readAmdGpus()), true);
check('readAmdGpus throws for a missing directory', (() => {
    try {
        return readAmdGpus('/nonexistent');
    } catch {
        return 'threw';
    }
})(), 'threw');
check('displayModeOf forces percent for CPU', displayModeOf({kind: 'cpu', display: 'both'}), 'percent');
check('displayModeOf keeps the mode for VRAM', displayModeOf({kind: 'gpu:nvidia-0', display: 'both'}), 'both');
check('hasSize is false only for CPU',
    [hasSize('cpu'), hasSize('memory'), hasSize('gpu:amd-card1')], [false, true, true]);
check('isGpuKind', [isGpuKind('gpu:nvidia-0'), isGpuKind('swap')], [true, false]);
check('sensorIcon', [sensorIcon('cpu'), sensorIcon('gpu:nvidia-0')], ['processor-symbolic', 'gpu-symbolic']);
check('sensorName uses the GPU model', sensorName('gpu:nvidia-0', new Map([['gpu:nvidia-0', 'RTX']])), 'VRAM (RTX)');
check('sensorName falls back to the GPU id', sensorName('gpu:nvidia-1', new Map()), 'VRAM (nvidia-1)');
const NET_DEV = 'Inter-|   Receive |  Transmit\n face |bytes packets|bytes\n'
    + '    lo: 100 1 0 0 0 0 0 0 100 1 0 0 0 0 0 0\n'
    + 'enp7s0: 5000 4 0 0 0 0 0 3 1000 1 0 0 0 0 0 0\n';
check('parseNetDev reads rx and tx bytes',
    [...parseNetDev(NET_DEV)], [['lo', {rx: 100, tx: 100}], ['enp7s0', {rx: 5000, tx: 1000}]]);
check('netRates converts bytes per second to Mbps', netRates(
    new Map([['eth', {rx: 0, tx: 0}]]),
    new Map([['eth', {rx: 25e6, tx: 125e3}]]),
    2
).get('eth'), {down: 100, up: 0.5});
check('netRates is 0 without a previous sample',
    netRates(null, new Map([['eth', {rx: 9, tx: 9}]]), 2).get('eth'), {down: 0, up: 0});
check('netRates is 0 when a counter resets', netRates(
    new Map([['eth', {rx: 500, tx: 500}]]),
    new Map([['eth', {rx: 100, tx: 100}]]),
    1
).get('eth'), {down: 0, up: 0});
check('formatRate both', formatRate({used: 123.4, total: 1000}, 'both'), '12% (123/1000Mbps)');
check('formatRate shows whole Mbps by default', formatRate({used: 2.345, total: 1000}, 'size'), '2/1000Mbps');
check('formatRate honours decimal places', formatRate({used: 2.345, total: 1000}, 'size', 2), '2.35/1000Mbps');
check('formatRate shows only the rate without a link speed', formatRate({used: 55, total: 0}, 'both'), '55Mbps');
check('valueLevel compares in the same unit',
    [valueLevel(500, 750, 900), valueLevel(800, 750, 900), valueLevel(950, 750, 900)],
    ['normal', 'warning', 'critical']);
check('createSensor scales network thresholds to the link speed', createSensor('net-down:eth', 2500),
    {kind: 'net-down:eth', display: 'percent', warning: 1875, critical: 2250, decimals: 0});
check('createSensor assumes 1000 Mbps without a link speed',
    [createSensor('net-up:wlan', 0).warning, createSensor('memory').critical],
    [750, 90]);
check('sensorLevel uses Mbps for network sensors',
    sensorLevel({kind: 'net-up:eth', warning: 100, critical: 200}, {used: 150, total: 1000}),
    'warning');
check('formatSensor formats network rates',
    formatSensor({kind: 'net-down:eth', display: 'size'}, {used: 40, total: 1000}), '40/1000Mbps');
check('network kind helpers',
    [isNetKind('net-up:eth'), netInterface('net-up:eth'), sensorName('net-down:eth', new Map())],
    [true, 'eth', 'Downstream (eth)']);
check('sensorName names upstream', sensorName('net-up:eth', new Map()), 'Upstream (eth)');
check('network icons',
    [sensorIcon('net-down:eth'), sensorIcon('net-up:eth')], ['download-symbolic', 'upload-symbolic']);
check('listNetworkInterfaces skips loopback', listNetworkInterfaces().includes('lo'), false);
check('readNetCounters reads loopback', readNetCounters().has('lo'), true);
check('displayModeLabel uses GB for memory',
    ['percent', 'value', 'size', 'both'].map(mode => displayModeLabel('memory', mode)),
    ['Percentage: 98%', 'Value: 31.2GB', 'Value/max: 31.2/32GB', 'Both: 98% (31.2/32GB)']);
check('displayModeLabel uses Mbps for network',
    ['percent', 'value', 'size', 'both'].map(mode => displayModeLabel('net-down:eth', mode)),
    ['Percentage: 12%', 'Value: 123Mbps', 'Value/max: 123/1000Mbps', 'Both: 12% (123/1000Mbps)']);
check('displayModeLabel uses the given decimals', displayModeLabel('memory', 'value', 2), 'Value: 31.2GB');
check('displayModeLabel rounds to whole GB', displayModeLabel('memory', 'value', 0), 'Value: 31GB');
const schemaSource = Gio.SettingsSchemaSource.new_from_directory('tests/.schemas', null, false);
const schema = schemaSource.lookup('org.gnome.shell.extensions.resource-monitor', false);
const newSettings = () => new Gio.Settings({settings_schema: schema, backend: Gio.memory_settings_backend_new()});
check('loadSensors reads the defaults', loadSensors(newSettings()).map(sensor => [sensor.kind, sensor.decimals]),
    [['cpu', 0], ['memory', 1], ['swap', 1]]);
const legacy = newSettings();
legacy.set_value('sensors', new GLib.Variant('a(ssdd)', [['net-up:eth', 'value', 100, 200]]));
check('loadSensors carries over the earlier format', loadSensors(legacy),
    [{kind: 'net-up:eth', display: 'value', warning: 100, critical: 200, decimals: 0}]);
const roundTrip = newSettings();
const saved = [{kind: 'gpu:nvidia-0', display: 'both', warning: 80, critical: 93.5, decimals: 2}];
saveSensors(roundTrip, saved);
check('saveSensors round-trips through loadSensors', loadSensors(roundTrip), saved);
saveSensors(legacy, loadSensors(legacy));
check('saving replaces the earlier format', legacy.get_user_value('sensor-config') !== null, true);
check('saving clears the earlier format', legacy.get_user_value('sensors'), null);
print(failures ? `${failures} failed` : 'all passed');
imports.system.exit(failures ? 1 : 0);
