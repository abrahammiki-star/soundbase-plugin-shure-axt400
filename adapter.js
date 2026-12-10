import { ShureAxt400Client, probe } from './driver/shure-axt400-client.js';

export const PRODUCT = 'plugin:shure-axt400/axt400';

const DEFAULT_PORT = 2202;
const MIN_FREQUENCY_HZ = 470_000_000;
const MAX_FREQUENCY_HZ = 814_000_000;
const RBW_HZ = [25_000, 100_000, 200_000];

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const clamp = (val, min, max) => Math.min(max, Math.max(min, val));

export async function discoverDevices(pluginConfig = {}) {
  const addresses = parseAddresses(pluginConfig.addresses);
  const found = await Promise.all(
    addresses.map(async ({ host, port }) => {
      const identity = await probe({ host, port });
      if (!identity) return null;
      return {
        id: `net:${host}:${port}`,
        name: `Shure ${identity.model} (${host})`,
        product: PRODUCT,
        transport: { kind: 'network', host, port },
      };
    })
  );
  return found.filter(Boolean);
}

function parseAddresses(raw) {
  if (typeof raw !== 'string') return [];
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [host, port] = entry.split(':');
      return { host, port: Number(port) || DEFAULT_PORT };
    });
}

export function createSpectrumAnalyzerAdapter(device) {
  return new ShureAxt400Adapter(device);
}

class ShureAxt400Adapter {
  constructor(device) {
    const { host, port } = addressOf(device);
    this.host = host;
    this.port = port;
    this.client = null;
    this.effective = null;
    this.sweeping = false;
    this.onFatal = null;
  }

  async open() {
    this.client = new ShureAxt400Client({ host: this.host, port: this.port });
    this.client.onFatal = (err) => this.onFatal?.(err);
    await this.client.connect();
    const identity = await this.client.identify();

    return {
      capabilities: {
        minFrequencyHz: MIN_FREQUENCY_HZ,
        maxFrequencyHz: MAX_FREQUENCY_HZ,
        rbwHz: [...RBW_HZ],
        controls: [],
      },
      identity: {
        model: identity.model,
        firmware: identity.firmware,
        manufacturer: identity.manufacturer,
      },
    };
  }

  async applyConfig(cfg = {}) {
    const previous = this.effective ?? { controls: {} };

    const rawStart = isNum(cfg.startHz) ? cfg.startHz : (previous.startHz ?? 518_000_000);
    const rawStop = isNum(cfg.stopHz) ? cfg.stopHz : (previous.stopHz ?? 578_000_000);

    const startHz = clamp(Math.round(rawStart), MIN_FREQUENCY_HZ, MAX_FREQUENCY_HZ - 1_000_000);
    const stopHz = clamp(Math.round(rawStop), startHz + 1_000_000, MAX_FREQUENCY_HZ);

    const rawPoints = isNum(cfg.pointCount) ? cfg.pointCount : (previous.pointCount ?? 401);
    const pointCount = clamp(Math.round(rawPoints), 51, 2401);

    const effective = {
      startHz,
      stopHz,
      pointCount,
      controls: { ...previous.controls },
    };

    if (isNum(cfg.rbwHz)) {
      effective.rbwHz = RBW_HZ.reduce((prev, curr) =>
        Math.abs(curr - cfg.rbwHz) < Math.abs(prev - cfg.rbwHz) ? curr : prev
      );
    } else if (isNum(previous.rbwHz)) {
      effective.rbwHz = previous.rbwHz;
    } else {
      effective.resolved = { rbwHz: 100_000 };
    }

    this.effective = effective;
    return effective;
  }

  async startSweep(onTrace) {
    if (this.sweeping) return;
    this.sweeping = true;

    if (!this.effective) {
      await this.applyConfig({});
    }

    (async () => {
      while (this.sweeping) {
        try {
          const amplitudes = await this.client.sweep({
            startHz: this.effective.startHz,
            stopHz: this.effective.stopHz,
            pointCount: this.effective.pointCount,
          });
          if (this.sweeping) onTrace(amplitudes);
        } catch (err) {
          if (!this.sweeping) return;
          this.onFatal?.(err);
          return;
        }
      }
    })();
  }

  async stopSweep() {
    this.sweeping = false;
  }

  async close() {
    this.sweeping = false;
    this.client?.close();
    this.client = null;
  }
}

function addressOf(device) {
  const config = device.config ?? {};
  if (config.host) {
    return { host: config.host, port: Number(config.port) || DEFAULT_PORT };
  }
  const match = /^net:([^:]+)(?::(\d+))?$/.exec(device.id ?? '');
  if (match) {
    return { host: match[1], port: Number(match[2]) || DEFAULT_PORT };
  }
  throw new Error(`Device ${device.id} has no IP address configured`);
}
