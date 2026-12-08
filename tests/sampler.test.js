import {
    cpuUsage,
    formatUsage,
    parseCpuTimes,
    parseMeminfo,
    parseNvidiaCsv,
    ratio,
    readAmdGpus,
    readCpuTimes,
    readMemory,
    usageLevel
} from '../src/sampler.js';
import { displayModeOf, hasSize, isGpuKind, sensorIcon, sensorName } from '../src/sensors.js';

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
check('hasSize is false only for CPU', [hasSize('cpu'), hasSize('memory'), hasSize('gpu:amd-card1')], [false, true, true]);
check('isGpuKind', [isGpuKind('gpu:nvidia-0'), isGpuKind('swap')], [true, false]);
check('sensorIcon', [sensorIcon('cpu'), sensorIcon('gpu:nvidia-0')], ['processor-symbolic', 'gpu-symbolic']);
check('sensorName uses the GPU model', sensorName('gpu:nvidia-0', new Map([['gpu:nvidia-0', 'RTX']])), 'RTX VRAM');
check('sensorName falls back to the GPU id', sensorName('gpu:nvidia-1', new Map()), 'nvidia-1 VRAM');
print(failures ? `${failures} failed` : 'all passed');
imports.system.exit(failures ? 1 : 0);
